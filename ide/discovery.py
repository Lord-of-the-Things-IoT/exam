"""Requirement 1: discovery of the Atlas things of the smart space.

A background thread joins the Atlas multicast group and turns every tweet into the
IDE's knowledge of the space: things, entities, services and relationships.

Scan completion ("freeze" until the IDE knows the space): an Atlas thing repeats the
same list of tweets forever (Communication_Manager.cpp: identity, language, entities,
services, relationships, then a pause). Multicast over WiFi can lose a tweet, so hearing
a repeated tweet is not enough. After the last new tweet heard from a thing, the IDE collects
the tweets that come round again; when one of them comes round a second time, a whole cycle
has passed with nothing new, even if some of its tweets were lost on the way (a tweet lost the
first time arrives as new and restarts the check). To be safe against datagrams duplicated by
the network, a repeat right after itself does not count and at least half a cycle must be seen. The scan is complete when
every thing is complete and no new thing has appeared for QUIET_S seconds; it also ends
after the timeout, with a warning.
"""
import collections
import ipaddress
import json
import os
import socket
import struct
import threading
import time

import atlas

QUIET_S = 5.0            # no new thing for this long once all known things are complete
DEFAULT_TIMEOUT_S = 300  # an Atlas cycle takes about 1 minute and the check needs two

SENSOR_TYPES = {"Report", "Condition"}
RELATION_KINDS = {"drive": "order", "control": "condition"}


def usable_ip(ip):
    """False for addresses that do not identify a remote host (0.0.0.0, loopback, empty)."""
    try:
        addr = ipaddress.ip_address((ip or "").strip())
    except ValueError:
        return False
    return not (addr.is_unspecified or addr.is_loopback)


class Space:
    """Everything the IDE has learned about the smart space. Thread safe.

    Addresses: Atlas tweets the IP of the interface eth0 (Ethernet module in the IoT-DDL) or
    tap0 (any other module). On a Raspberry Pi on WiFi the interface is wlan0, so the lookup
    fails and the tweet says 0.0.0.0. The IDE then uses the source address of the
    tweets. The developer can also set an address by hand (kept in settings_file).
    """

    def __init__(self, timeout_s=DEFAULT_TIMEOUT_S, settings_file=None, overrides=None):
        self.lock = threading.Lock()
        self.timeout_s = timeout_s
        self.settings_file = settings_file
        self.overrides = self._load_overrides()
        self.overrides.update(overrides or {})
        self.events = collections.deque(maxlen=500)
        self.event_seq = 0
        self.reset()

    def _load_overrides(self):
        try:
            with open(self.settings_file) as f:
                return dict(json.load(f).get("addresses", {}))
        except (TypeError, OSError, ValueError):
            return {}

    def _save_overrides(self):
        if not self.settings_file:
            return
        try:
            try:   # the settings file is shared (the app store keeps the working directory there)
                with open(self.settings_file) as f:
                    data = json.load(f)
            except (OSError, ValueError):
                data = {}
            data["addresses"] = self.overrides
            with open(self.settings_file, "w") as f:
                json.dump(data, f, indent=2)
        except OSError as e:
            self.log("warn", f"Cannot save the addresses in {os.path.basename(self.settings_file)}: {e}")

    def set_address(self, thing_id, ip):
        """Sets (or clears, with an empty ip) the address of a thing by hand."""
        ip = (ip or "").strip()
        if ip and not usable_ip(ip):
            raise ValueError(f"{ip} is not a valid IPv4 or IPv6 address of a remote host")
        with self.lock:
            if ip:
                self.overrides[thing_id] = ip
            else:
                self.overrides.pop(thing_id, None)
        self._save_overrides()
        self.log("info", f"{thing_id}: address set by hand to {ip}" if ip else
                 f"{thing_id}: address set by hand removed, using the detected one")

    def _address(self, t):
        """(ip, source) actually used to reach a thing."""
        if t["id"] in self.overrides:
            return self.overrides[t["id"]], "manual"
        if usable_ip(t["tweet_ip"]):
            return t["tweet_ip"], "tweet"
        return t["packet_ip"], "packet"

    # ------------------------------------------------------------ state

    _STATE = ("things", "counts", "started", "last_new_thing", "ready_at", "ready_reason", "last_tweet")

    def reset(self):
        """Forgets everything and starts a new scan.

        If a scan had already completed, what the IDE knew is kept aside, so that a scan
        started from the running IDE can be cancelled (cancel_scan). The first scan cannot.
        """
        with self.lock:
            done = getattr(self, "ready_at", None) is not None
            self._previous = {k: getattr(self, k) for k in self._STATE} if done else None
            self.things = {}
            self.last_tweet = None
            self.counts = {}   # tweets received per "Tweet Type", whatever the type
            self.started = time.time()
            self.last_new_thing = self.started
            self.ready_at = None
            self.ready_reason = ""
        self.log("info", "Scanning the smart space: listening to Atlas tweets on "
                         f"{atlas.MULTICAST_GROUP}:{atlas.MULTICAST_PORT}")

    def cancel_scan(self):
        """Stops a rescan and goes back to what the IDE knew before it. False if not possible."""
        with self.lock:
            if self._previous is None or self.ready_at is not None:
                return False
            for k, v in self._previous.items():
                setattr(self, k, v)
            self._previous = None
        self.log("info", "Scan cancelled: back to what the IDE knew before")
        return True

    def log(self, level, text):
        with self.lock:
            self.event_seq += 1
            self.events.append({"id": self.event_seq, "t": time.time(), "level": level,
                                "source": "discovery", "text": text})

    def add_event(self, level, source, text):
        """Used by other parts of the IDE (service calls, apps) to write to the console."""
        with self.lock:
            self.event_seq += 1
            self.events.append({"id": self.event_seq, "t": time.time(), "level": level,
                                "source": source, "text": text})

    def events_since(self, since):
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
        new_thing = completed = new_kind = False
        with self.lock:
            t = self.things.get(thing_id)
            if t is None:
                new_thing = True
                self.last_new_thing = time.time()
                t = self.things[thing_id] = {
                    "id": thing_id, "space": "", "name": thing_id, "model": "", "vendor": "",
                    "owner": "", "description": "", "os": "", "tweet_ip": "", "packet_ip": ip,
                    "port": str(atlas.API_PORT),
                    "network": "", "protocol": "", "entities": {}, "services": {},
                    "relationships": {}, "first_seen": time.time(), "last_seen": 0,
                    "tweets": 0, "complete": False, "other": {}, "_heard": set(), "_seq": [], "_since": set(), "_wrapped": False, "_identity": False, "_language": False,
                }
            t["last_seen"] = time.time()
            t["packet_ip"] = ip
            t["tweets"] += 1
            t["space"] = tweet.get("Space ID") or t["space"]
            self.counts[kind] = self.counts.get(kind, 0) + 1
            late = twice = False
            self.last_tweet = {"t": time.time(), "ip": ip, "thing": thing_id, "kind": kind, "raw": raw.decode(errors="replace")}
            if raw in t["_heard"]:
                twice = raw == t.get("_prev_raw")   # the same datagram twice in a row (duplicated by the network)
                t["_wrapped"] = True   # its cycle started again: every tweet heard at least once
                # a tweet already seen since the last new one comes round again: a whole cycle has
                # passed with nothing new. Not for a datagram repeated right after itself, only after
                # half a cycle at least, and only if nothing tweeted points to a missing tweet
                if (not t["complete"] and not twice and raw in t["_since"]
                        and len(t["_since"]) >= max(2, len(t["_heard"]) // 2) and self._consistent(t)):
                    t["complete"] = completed = True
                t["_since"].add(raw)
            else:
                t["_heard"].add(raw)
                t["_seq"].append(kind)
                t["_since"] = {raw}   # the check starts again from this new tweet
                late = t["complete"]
            t["_prev_raw"] = raw

            if kind == "Identity_Thing":
                t["_identity"] = True
                for key, field in (("name", "Name"), ("model", "Model"), ("vendor", "Vendor"),
                                   ("owner", "Owner"), ("description", "Description"), ("os", "OS")):
                    t[key] = (tweet.get(field) or "").strip() or t[key]
            elif kind == "Identity_Language":
                t["_language"] = True
                t["tweet_ip"] = tweet.get("IP", "")
                t["port"] = tweet.get("Port") or t["port"]
                t["network"] = tweet.get("Network Name", "")
                t["protocol"] = tweet.get("Communication Language", "")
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
                    new_kind = len(seen) == 1
        if new_thing:
            self.log("ok", f"New thing {thing_id} heard from {ip}")
        if kind == "Identity_Language" and not usable_ip(tweet.get("IP", "")) and not t.get("_ip_noted"):
            t["_ip_noted"] = True
            self.log("info", f"{thing_id} tweets address {tweet.get('IP') or '(none)'}: "
                             f"using the address its tweets come from, {ip}")
        if twice:
            self.log("warn", f"{thing_id}: the same {kind} tweet arrived twice in a row (duplicated on the network)")
        if new_kind:
            self.log("info", f"{thing_id}: new tweet type {kind}, shown in the Things tab")
        if completed:
            self.log("ok", f"{thing_id}: full tweet cycle heard twice, nothing missing")
        if late:
            self.log("warn", f"{thing_id}: a {kind} tweet arrived after the scan (lost earlier on the network)")

    @staticmethod
    def _consistent(t):
        """True when the knowledge of a thing has no visible gap: its identity and language
        tweets, the entity of every service and the services of every relationship were heard.
        A tweet lost twice in a row is still possible, but no longer goes unnoticed when
        another tweet refers to it."""
        if not t["_identity"] or not t["_language"]:
            return False
        if any(s["entity"] not in t["entities"] for s in t["services"].values()):
            return False
        return all(r["first"] in t["services"] and r["second"] in t["services"]
                   for r in t["relationships"].values())

    # ------------------------------------------------------------ scan status

    def scan_status(self):
        """Returns (state, reason); moves to "ready" when the scan is complete."""
        with self.lock:
            if self.ready_at is None:
                now = time.time()
                things = self.things.values()
                all_complete = bool(self.things) and all(t["complete"] for t in things)
                if all_complete and now - self.last_new_thing >= QUIET_S:
                    self.ready_at, self.ready_reason = now, "complete"
                elif now - self.started >= self.timeout_s:
                    self.ready_at = now
                    self.ready_reason = "timeout-empty" if not self.things else "timeout-partial"
                if self.ready_at is not None:
                    reason = self.ready_reason
                else:
                    return "scanning", ""
            elif self.ready_reason != "complete" and self.things and all(t["complete"] for t in self.things.values()):
                # the timeout came first, but the missing cycles have been confirmed since
                self.ready_reason = reason = "complete"
            else:
                return "ready", self.ready_reason
        messages = {
            "complete": ("ok", "Scan completed: every thing has repeated its tweet cycle with nothing missing"),
            "timeout-partial": ("warn", "Scan timeout: some things did not complete their tweet cycle"),
            "timeout-empty": ("warn", "Scan timeout: no Atlas thing heard. Is Atlas running?"),
        }
        self.log(*messages[reason])
        return "ready", reason

    # ------------------------------------------------------------ views for the UI

    def snapshot(self):
        """A JSON-ready copy of the knowledge, organized for the tabs."""
        state, reason = self.scan_status()
        with self.lock:
            now = time.time()
            things, services, relationships = [], [], []
            for tid in sorted(self.things, key=str.lower):
                t = self.things[tid]
                entities = []
                for e in sorted(t["entities"].values(), key=lambda e: e["name"].lower()):
                    svc = sorted(n for n, s in t["services"].items() if s["entity"] == e["id"])
                    entities.append(dict(e, services=svc))
                ip, ip_source = self._address(t)
                things.append({
                    k: v for k, v in t.items() if not k.startswith("_") and k not in ("entities", "services", "relationships")
                } | {"ip": ip, "ip_source": ip_source, "cycle": list(t["_seq"]),
                     "confirmed": min(len(t["_since"]) - 1, len(t["_seq"])), "heard_once": t["_wrapped"],
                     "entities": entities, "n_services": len(t["services"]),
                     "n_relationships": len(t["relationships"]),
                     "last_tweet_s": round(now - t["last_seen"], 1)})
                ent_names = {e["id"]: e["name"] for e in t["entities"].values()}
                for name in sorted(t["services"], key=str.lower):
                    s = t["services"][name]
                    services.append(dict(s, thing=tid, entity_name=ent_names.get(s["entity"], s["entity"]),
                                         kind="sensor" if s["type"] in SENSOR_TYPES else "actuator"))
                for r in t["relationships"].values():
                    first, second = t["services"].get(r["first"]), t["services"].get(r["second"])
                    relationships.append(dict(
                        r, thing=tid, kind=RELATION_KINDS.get(r["type"].lower(), "other"),
                        first_entity=ent_names.get(first["entity"]) if first else None,
                        second_entity=ent_names.get(second["entity"]) if second else None,
                        # the second service may be an unbounded service: it is resolved by
                        # name among the services the thing tweets (see PROGETTO.md, option B)
                        resolved=bool(first and second),
                    ))
            order = {"order": 0, "condition": 1, "other": 2}
            relationships.sort(key=lambda r: (order[r["kind"]], r["thing"].lower(), r["name"].lower()))
            return {
                "scan": {
                    "state": state, "reason": reason, "started": self.started,
                    "elapsed": round(now - self.started, 1), "timeout": self.timeout_s,
                    "cancellable": state == "scanning" and self._previous is not None,
                    "last_tweet": self.last_tweet and dict(self.last_tweet, age=round(now - self.last_tweet["t"], 1)),
                    "ready_at": self.ready_at, "counts": dict(self.counts),
                    "things": len(self.things),
                    "complete": sum(1 for t in self.things.values() if t["complete"]),
                },
                "spaces": sorted({t["space"] for t in self.things.values() if t["space"]}),
                "things": things, "services": services, "relationships": relationships,
            }

    def find_service(self, thing_id, service):
        """Returns (thing info, service info) or raises KeyError."""
        with self.lock:
            t = self.things[thing_id]
            return ({"id": t["id"], "space": t["space"], "ip": self._address(t)[0], "port": t["port"]},
                    dict(t["services"][service]))


def listen(space, stop=None):
    """Joins the Atlas multicast group and feeds every tweet to `space`, forever."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if hasattr(socket, "SO_REUSEPORT"):
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
    sock.bind(("", atlas.MULTICAST_PORT))
    mreq = struct.pack("4s4s", socket.inet_aton(atlas.MULTICAST_GROUP), socket.inet_aton("0.0.0.0"))
    sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
    sock.settimeout(1.0)
    while stop is None or not stop.is_set():
        try:
            data, (ip, _) = sock.recvfrom(65535)
        except socket.timeout:
            continue
        try:
            space.on_tweet(data, ip)
        except Exception as e:  # a malformed tweet must not stop discovery
            space.log("warn", f"Ignored a malformed tweet from {ip}: {e}")


def start(space):
    thread = threading.Thread(target=listen, args=(space,), name="discovery", daemon=True)
    thread.start()
    return thread
