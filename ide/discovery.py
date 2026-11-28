"""Requirement 1: discovery of the Atlas things of the smart space.

A scan joins the Atlas multicast group and turns every tweet into the IDE's knowledge
of the space: things, entities, services and relationships. It runs only at startup and
when a new scan is requested (Space.reset); when the scan ends the socket is closed.

Scan completion ("freeze" until the IDE knows the space): an Atlas thing repeats the
same list of tweets forever (Communication_Manager.cpp: identity, language, entities,
services, relationships, then a pause). Multicast over WiFi can lose a tweet, so hearing
a repeated tweet is not enough. After the last new tweet heard from a thing, the IDE collects
the tweets that come round again; when one of them comes round a second time, a whole cycle
has passed with nothing new, even if some of its tweets were lost on the way (a tweet lost the
first time arrives as new and restarts the check). To be safe against datagrams duplicated by
the network, a repeat right after itself does not count and at least half a cycle must be seen.
The scan is complete when every thing heard is complete; it also ends after the timeout,
with a warning.
"""
import collections
import ipaddress
import socket
import struct
import threading
import time
from dataclasses import dataclass, field

import atlas

DEFAULT_TIMEOUT_S = 300  # an Atlas cycle takes about 89 s (measured) and the check needs two

RELATION_KINDS = {"drive": "order", "control": "condition"}

SCAN_MESSAGES = {
    "complete": ("ok", "Scan done, every thing confirmed"),
    "timeout-partial": ("warn", "Scan timed out, some things are not confirmed"),
    "timeout-empty": ("warn", "Scan timed out, no things heard. Is Atlas running?"),
}


def usable_ip(ip):
    """False for addresses that do not identify a remote host (0.0.0.0, loopback, empty)."""
    try:
        addr = ipaddress.ip_address((ip or "").strip())
    except ValueError:
        return False
    return not (addr.is_unspecified or addr.is_loopback)


@dataclass
class Scan:
    """What one scan has learned."""
    things: dict = field(default_factory=dict)
    counts: dict = field(default_factory=dict)   # tweets received per "Tweet Type", whatever the type
    started: float = field(default_factory=time.time)
    ready_at: float | None = None
    ready_reason: str = ""
    last_tweet: dict | None = None


class Space:
    """Everything the IDE has learned about the smart space. Thread safe.

    Addresses: Atlas tweets the IP of the interface eth0 (Ethernet module in the IoT-DDL) or
    tap0 (any other module). On a Raspberry Pi on WiFi the interface is wlan0, so the lookup
    fails and the tweet says 0.0.0.0. The IDE then uses the source address of the
    tweets. The developer can also set an address by hand (set_address, or --thing-ip):
    it is kept in memory only and survives new scans.
    """

    def __init__(self, timeout_s=DEFAULT_TIMEOUT_S, overrides=None):
        """Initialize the thread-safe smart space store and start the initial scan."""
        self.lock = threading.Lock()
        self.timeout_s = timeout_s
        self.overrides = dict(overrides or {})
        self.events = collections.deque(maxlen=500)
        self.event_seq = 0
        self.scan = Scan()
        self._previous = None
        self._listening = False
        self._thread = None

    def set_address(self, thing_id, ip):
        """Sets (or clears, with an empty ip) the address of a thing by hand."""
        ip = (ip or "").strip()
        if ip and not usable_ip(ip):
            raise ValueError(f"{ip} is not a valid remote IPv4 or IPv6 address")
        with self.lock:
            if ip:
                self.overrides[thing_id] = ip
            else:
                self.overrides.pop(thing_id, None)
        self.log("info", f"{thing_id} address set to {ip}" if ip else
                 f"{thing_id} address reset, using the detected one")

    def _address(self, t):
        """(ip, source) actually used to reach a thing."""
        if t["id"] in self.overrides:
            return self.overrides[t["id"]], "manual"
        if usable_ip(t["tweet_ip"]):
            return t["tweet_ip"], "tweet"
        return t["packet_ip"], "packet"

    # ------------------------------------------------------------ state

    def reset(self):
        """Starts a new scan, listening again if the listener is not running. Returns the listener thread.

        If a scan had already completed, what the IDE knew is kept aside: apps keep using it
        while the new scan runs, and the scan can be cancelled (cancel_scan). The first scan
        cannot be cancelled.
        """
        with self.lock:
            done = self.scan.ready_at is not None
            self._previous = self.scan if done else self._previous
            self.scan = Scan()
            start = not self._listening
            self._listening = True
            old = self._thread
        self.log("info", "Listening for Atlas tweets on "
                         f"{atlas.MULTICAST_GROUP}:{atlas.MULTICAST_PORT}")
        if start:
            if old:
                old.join()   # it has decided to stop: never two listeners at once
            self._thread = threading.Thread(target=listen, args=(self,), name="discovery", daemon=True)
            self._thread.start()
        return self._thread

    def cancel_scan(self):
        """Stops a rescan and goes back to what the IDE knew before it. False if not possible."""
        with self.lock:
            if self._previous is None or self.scan.ready_at is not None:
                return False
            self.scan, self._previous = self._previous, None
        self.log("info", "Scan cancelled, back to the previous state")
        return True

    def log(self, level, text):
        """Record a discovery log event in the console buffer."""
        self.add_event(level, "discovery", text)

    def add_event(self, level, source, text):
        """Used by other parts of the IDE (service calls, apps) to write to the console."""
        with self.lock:
            self.event_seq += 1
            self.events.append({"id": self.event_seq, "t": time.time(), "level": level,
                                "source": source, "text": text})

    def events_since(self, since):
        """Return all console events with an ID greater than since."""
        with self.lock:
            return [e for e in self.events if e["id"] > since]

    # ------------------------------------------------------------ tweets

    def on_tweet(self, data, ip):
        """Updates the knowledge with one received tweet."""
        tweet = atlas.parse_tweet(data.decode(errors="replace"))
        kind = tweet.get("Tweet Type")
        thing_id = tweet.get("Thing ID")
        if not kind or not thing_id:
            return
        raw = data.strip()
        notes = []
        with self.lock:
            scan = self.scan
            t = scan.things.get(thing_id)
            if t is None:
                notes.append(("ok", f"Found {thing_id} at {ip}"))
                t = scan.things[thing_id] = {
                    "id": thing_id,
                    "space": "",
                    "name": thing_id,
                    "model": "",
                    "vendor": "",
                    "owner": "",
                    "description": "",
                    "os": "",
                    "tweet_ip": "",
                    "packet_ip": ip,
                    "port": str(atlas.API_PORT),
                    "network": "",
                    "protocol": "",
                    "entities": {},
                    "services": {},
                    "relationships": {},
                    "first_seen": time.time(),
                    "last_seen": 0,
                    "tweets": 0,
                    "complete": False,
                    "other": {},
                    "_heard": set(),
                    "_seq": [],
                    "_since": set(),
                    "_wrapped": False,
                }
            t["last_seen"] = time.time()
            t["packet_ip"] = ip
            t["tweets"] += 1
            t["space"] = tweet.get("Space ID") or t["space"]
            scan.counts[kind] = scan.counts.get(kind, 0) + 1
            scan.last_tweet = {"t": time.time(), "ip": ip, "thing": thing_id, "kind": kind,
                               "raw": raw.decode(errors="replace")}
            if raw in t["_heard"]:
                twice = raw == t.get("_prev_raw")   # the same datagram twice in a row (duplicated by the network)
                if twice:
                    notes.append(("warn", f"{thing_id} sent the same {kind} tweet twice in a row"))
                t["_wrapped"] = True   # its cycle started again: every tweet heard at least once
                # a tweet already seen since the last new one comes round again: a whole cycle has
                # passed with nothing new. Not for a datagram repeated right after itself, only after
                # half a cycle at least, and only if nothing tweeted points to a missing tweet
                if (not t["complete"] and not twice and raw in t["_since"]
                        and len(t["_since"]) >= max(2, len(t["_heard"]) // 2) and self._consistent(t)):
                    t["complete"] = True
                    notes.append(("ok", f"{thing_id} confirmed (full loop heard twice)"))
                t["_since"].add(raw)
            else:
                t["_heard"].add(raw)
                t["_seq"].append(kind)
                t["_since"] = {raw}   # the check starts again from this new tweet
            t["_prev_raw"] = raw

            if kind == "Identity_Thing":
                for key, field_name in (("name", "Name"), ("model", "Model"), ("vendor", "Vendor"),
                                        ("owner", "Owner"), ("description", "Description"), ("os", "OS")):
                    t[key] = (tweet.get(field_name) or "").strip() or t[key]
            elif kind == "Identity_Language":
                t["tweet_ip"] = tweet.get("IP", "")
                t["port"] = tweet.get("Port") or t["port"]
                t["network"] = tweet.get("Network Name", "")
                t["protocol"] = tweet.get("Communication Language", "")
                if not usable_ip(t["tweet_ip"]) and not t.get("_ip_noted"):
                    t["_ip_noted"] = True
                    notes.append(("info", f"{thing_id} tweets address {t['tweet_ip'] or '(none)'}, "
                                          f"using {ip} (where its tweets come from)"))
            elif kind == "Identity_Entity":
                eid = tweet.get("ID", "")
                t["entities"][eid] = {
                    "id": eid, "name": tweet.get("Name", eid), "type": tweet.get("Type", ""),
                    "owner": tweet.get("Owner", ""), "vendor": tweet.get("Vendor", ""),
                    "description": tweet.get("Description", ""),
                }
            elif kind == "Service":
                inputs, output = atlas.parse_api(tweet.get("API", ""))
                name = tweet.get("Name", "")
                t["services"][name] = {
                    "name": name, "entity": tweet.get("Entity ID", ""),
                    "inputs": [{"name": n, "type": ty} for n, ty in inputs], "output": output,
                    "type": tweet.get("Type", ""), "category": tweet.get("AppCategory", ""),
                    "vendor": tweet.get("Vendor", ""), "keywords": tweet.get("Keywords", ""),
                    "description": tweet.get("Description", ""), "api": tweet.get("API", ""),
                }
            elif kind == "Relationship":
                name = tweet.get("Name", "")
                t["relationships"][name] = {
                    "name": name, "type": tweet.get("Type", ""), "category": tweet.get("Category", ""),
                    "owner": tweet.get("Owner", ""), "description": tweet.get("Description", ""),
                    "first": tweet.get("FS name", ""), "second": tweet.get("SS name", ""),
                }
            else:
                # a Tweet Type the IDE does not know: keep its fields exactly as they arrived
                fields = {k: v for k, v in tweet.items() if k not in ("Tweet Type", "Thing ID", "Space ID")}
                seen = t["other"].setdefault(kind, [])
                if fields not in seen:
                    seen.append(fields)
                    if len(seen) == 1:
                        notes.append(("info", f"{thing_id} sent a new tweet type, {kind} (see Things)"))
        for level, text in notes:
            self.log(level, text)

    @staticmethod
    def _consistent(t):
        """True when the knowledge of a thing has no visible gap: its identity and language
        tweets, the entity of every service and the services of every relationship were heard.
        A tweet lost twice in a row is still possible, but no longer goes unnoticed when
        another tweet refers to it."""
        if "Identity_Thing" not in t["_seq"] or "Identity_Language" not in t["_seq"]:
            return False
        if any(s["entity"] not in t["entities"] for s in t["services"].values()):
            return False
        return all(r["first"] in t["services"] and r["second"] in t["services"]
                   for r in t["relationships"].values())

    # ------------------------------------------------------------ scan status

    def _advance(self):
        """Moves the scan to "ready" when it is due (lock held). Returns (state, reason, log note)."""
        scan = self.scan
        if scan.ready_at is not None:
            return "ready", scan.ready_reason, None
        if scan.things and all(t["complete"] for t in scan.things.values()):
            scan.ready_reason = "complete"
        elif time.time() - scan.started >= self.timeout_s:
            scan.ready_reason = "timeout-partial" if scan.things else "timeout-empty"
        else:
            return "scanning", "", None
        scan.ready_at = time.time()
        return "ready", scan.ready_reason, SCAN_MESSAGES[scan.ready_reason]

    def scan_status(self):
        """Returns (state, reason); moves to "ready" when the scan is complete."""
        with self.lock:
            state, reason, note = self._advance()
        if note:
            self.log(*note)
        return state, reason

    def keep_listening(self):
        """Used by the listener: False, for good, once the scan is no longer running."""
        with self.lock:
            state, _, note = self._advance()
            if state != "scanning":
                self._listening = False
            listening = self._listening
        if note:
            self.log(*note)
        return listening

    def stop_listening(self):
        with self.lock:
            self._listening = False

    # ------------------------------------------------------------ views for the UI

    def snapshot(self):
        """Return a thread-safe, JSON-ready view of scan state, Things, Services, and Relationships."""
        state, reason = self.scan_status()
        with self.lock:
            scan = self.scan
            now = time.time()
            things, relationships = [], []
            for tid in sorted(scan.things, key=str.lower):
                t = scan.things[tid]
                entities = []
                for e in sorted(t["entities"].values(), key=lambda e: e["name"].lower()):
                    svc = sorted(n for n, s in t["services"].items() if s["entity"] == e["id"])
                    entities.append(dict(e, services=svc))
                ip, ip_source = self._address(t)
                info = {}
                for k, v in t.items():
                    if not k.startswith("_") and k not in ("entities", "services", "relationships"):
                        info[k] = v
                info.update({"ip": ip, "ip_source": ip_source, "cycle": list(t["_seq"]),
                             "confirmed": min(len(t["_since"]) - 1, len(t["_seq"])),
                             "heard_once": t["_wrapped"], "entities": entities,
                             "n_services": len(t["services"]),
                             "n_relationships": len(t["relationships"]),
                             "last_tweet_s": round(now - t["last_seen"], 1)})
                things.append(info)
                ent_names = self._entity_names(t)
                for r in t["relationships"].values():
                    first, second = t["services"].get(r["first"]), t["services"].get(r["second"])
                    relationships.append(dict(
                        r, thing=tid, kind=RELATION_KINDS.get(r["type"].lower(), "other"),
                        first_entity=ent_names.get(first["entity"]) if first else None,
                        second_entity=ent_names.get(second["entity"]) if second else None,
                        # the second service may be an unbounded service: it is resolved by
                        # name among the services the thing tweets
                        resolved=bool(first and second),
                    ))
            order = {"order": 0, "condition": 1, "other": 2}
            relationships.sort(key=lambda r: (order[r["kind"]], r["thing"].lower(), r["name"].lower()))
            return {
                "scan": {
                    "state": state, "reason": reason, "started": scan.started,
                    "elapsed": round(now - scan.started, 1), "timeout": self.timeout_s,
                    "cancellable": state == "scanning" and self._previous is not None,
                    "last_tweet": scan.last_tweet and dict(scan.last_tweet, age=round(now - scan.last_tweet["t"], 1)),
                    "ready_at": scan.ready_at, "counts": dict(scan.counts),
                    "things": len(scan.things),
                    "complete": sum(1 for t in scan.things.values() if t["complete"]),
                },
                "spaces": sorted({t["space"] for t in scan.things.values() if t["space"]}),
                "things": things, "services": self._services(scan), "relationships": relationships,
            }

    @staticmethod
    def _entity_names(t):
        names = {}
        for e in t["entities"].values():
            names[e["id"]] = e["name"]
        return names

    def _services(self, scan):
        """All the services of a scan (lock held), in the shape of snapshot()["services"]."""
        services = []
        for tid in sorted(scan.things, key=str.lower):
            t = scan.things[tid]
            ent_names = self._entity_names(t)
            for name in sorted(t["services"], key=str.lower):
                s = t["services"][name]
                services.append(dict(s, thing=tid, entity_name=ent_names.get(s["entity"], s["entity"])))
        return services

    def _app_scan(self):
        """The scan apps work with (lock held): the one before a rescan in progress, if any."""
        if self._previous is not None and self.scan.ready_at is None:
            return self._previous
        return self.scan

    def app_services(self):
        """The services apps can use, in the shape of snapshot()["services"]. During a
        rescan they are the ones known before it."""
        with self.lock:
            return self._services(self._app_scan())

    def find_service(self, thing_id, service):
        """Returns (thing info, service info) for a service or raises KeyError if missing. Same data as app_services()."""
        with self.lock:
            t = self._app_scan().things[thing_id]
            return ({"id": t["id"], "space": t["space"], "ip": self._address(t)[0], "port": t["port"]},
                    dict(t["services"][service]))


def local_ipv4():
    """The IPv4 addresses of this machine (default route first), loopback excluded."""
    found = []
    try:  # the interface of the default route: a UDP connect sends no packet
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))   # TEST-NET-1, a documentation address: never reached
            found.append(s.getsockname()[0])
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            found.append(info[4][0])
    except OSError:
        pass
    return [ip for ip in dict.fromkeys(found) if not ipaddress.ip_address(ip).is_loopback]


def join_group(sock):
    """Joins the Atlas multicast group on every local interface. Returns the interfaces joined.

    Why not just join on 0.0.0.0: a multicast membership holds for ONE interface, and with
    0.0.0.0 the OS picks it. Linux takes the interface of the default route (the WiFi the
    things are on), but Windows may pick another adapter, e.g. a virtual one of VirtualBox,
    a VPN or WSL, and then no tweet is ever received. Tested on Windows 11 with a VirtualBox
    host-only adapter: 0 tweets joining on 0.0.0.0, even with the WiFi given the lowest
    interface metric; all the tweets joining on the WiFi address. So the IDE joins on
    0.0.0.0 (the old behaviour) and then on each local address too.
    """
    group = socket.inet_aton(atlas.MULTICAST_GROUP)
    joined = []
    for ip in ["0.0.0.0"] + local_ipv4():
        try:
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP,
                            struct.pack("4s4s", group, socket.inet_aton(ip)))
            joined.append(ip)
        except OSError:  # e.g. that interface is already joined through 0.0.0.0
            pass
    if not joined:
        raise OSError("cannot join the multicast group on any interface")
    return joined


def listen(space):
    """Joins the Atlas multicast group and feeds every tweet to `space` while its scan runs."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if hasattr(socket, "SO_REUSEPORT"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        sock.bind(("", atlas.MULTICAST_PORT))
        joined = [ip for ip in join_group(sock) if ip != "0.0.0.0"]
        space.log("info", "Joined the group on " + (", ".join(joined) or "the default interface"))
        sock.settimeout(1.0)
        while space.keep_listening():
            try:
                data, (ip, _) = sock.recvfrom(65535)
            except socket.timeout:
                continue
            try:
                space.on_tweet(data, ip)
            except Exception as e:  # a malformed tweet must not stop discovery
                space.log("warn", f"Ignored a bad tweet from {ip} ({e})")
    except OSError as e:
        space.log("error", f"Cannot listen for Atlas tweets ({e})")
        space.stop_listening()
    finally:
        sock.close()


def start(space):
    """Startup scan: starts listening. Returns the listener thread."""
    return space.reset()
