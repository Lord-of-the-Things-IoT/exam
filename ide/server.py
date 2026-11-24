#!/usr/bin/env python3
"""Atlas IoT App IDE: server.

Runs the discovery thread and serves the IDE (web/) plus a small JSON API:

    GET  /api/state            scan status, space meta information, things, services, relationships
    GET  /api/events?since=N   console events after id N
    POST /api/rescan           forget everything and scan the smart space again
    POST /api/rescan/cancel    stop a rescan and go back to what the IDE knew before
    POST /api/check            {"expr"}: check a Condition text, list the service calls it contains
    POST /api/call             {"thing", "service", "args"}: call one service (test from the Services tab)
    POST /api/address          {"thing", "ip"}: set the address of a thing by hand, kept while the IDE runs ("" goes back to the detected one)
    GET  /api/apps             the .iot apps of the Atlas working directory
    GET  /api/apps/read?file=  one app
    POST /api/apps/save        {"app", "file", "folder", "overwrite"}: save an app (".iot" added when missing)
    POST /api/apps/delete      {"file"}: delete an app from the working directory
    POST /api/workdir          {"path"}: change the Atlas working directory
    GET  /api/runs             the app runs since the IDE started (also in /api/state)
    POST /api/apps/activate    {"file"} or {"app"}: start running an app
    POST /api/runs/stop        {"id"}: stop an active app
    POST /api/runs/clear       forget the runs that are no longer active

Usage:
    python3 ide/server.py                  # then open http://localhost:8000
    python3 ide/server.py --port 8080 --scan-timeout 120
    python3 ide/server.py --thing-ip RPi_LOTT=192.168.8.135
"""
import argparse
import json
import os
import socket
import sys
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import apps
import atlas
import discovery
import runtime

WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")
# Local file with the last Atlas working directory
SETTINGS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ide_settings.json")


def local_ip():
    """The address of the server machine on the network that reaches the smart space."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect((atlas.MULTICAST_GROUP, atlas.MULTICAST_PORT))  # no packet is sent
            return s.getsockname()[0]
        except OSError:
            return "127.0.0.1"


class IDE:
    """Shared state of the running IDE."""

    def __init__(self, port, scan_timeout, addresses=None, workdir=None):
        self.port = port
        self.apps = apps.AppStore(SETTINGS_FILE, workdir)
        self.space = discovery.Space(timeout_s=scan_timeout, overrides=addresses)
        self.started = time.time()
        self.call_locks = {}  # one call at a time per thing
        self.runner = runtime.Runner(self.app_call, self.resolve, self.space.add_event)

    def resolve(self, thing, name):
        """(thing id, service) for "Service" or "Thing.Service"; KeyError if unknown or ambiguous."""
        found = [(s["thing"], s) for s in self.space.app_services()
                 if s["name"] == name and (not thing or s["thing"] == thing)]
        if len(found) != 1:
            raise KeyError(name)
        return found[0]

    def app_call(self, thing_id, service, args):
        """A service call made by a running app (its log goes to the app's own lines)."""
        thing, _ = self.space.find_service(thing_id, service)
        with self.call_locks.setdefault(thing_id, threading.Lock()):
            result, _ = atlas.call_service(thing["ip"], thing_id, thing["space"], service, args)
        return result

    def meta(self):
        """Stuff about the IDE itself (address, port, multicast group) shown in the header."""
        return {
            "ide_ip": local_ip(), "ide_port": self.port, "hostname": socket.gethostname(),
            "multicast": f"{atlas.MULTICAST_GROUP}:{atlas.MULTICAST_PORT}",
            "api_port": atlas.API_PORT, "started": self.started,
        }

    def call(self, thing_id, service, args):
        """A service call from the Services tab (Try it): checks the inputs, logs to the console
        and returns the result with how long it took."""
        try:
            thing, svc = self.space.find_service(thing_id, service)
        except KeyError:
            raise ValueError(f"Unknown service {thing_id}.{service}")
        if len(args) != len(svc["inputs"]):
            raise ValueError(f"{service} needs {len(svc['inputs'])} input(s), got {len(args)}")
        args = [int(a) if svc["inputs"][i]["type"] == "int" else a for i, a in enumerate(args)]
        label = f"{thing_id}.{service}({', '.join(map(str, args))})"
        lock = self.call_locks.setdefault(thing_id, threading.Lock())
        t0 = time.time()
        with lock:
            try:
                result, _ = atlas.call_service(thing["ip"], thing_id, thing["space"], service, args)
            except atlas.AtlasCallError as e:
                self.space.add_event("error", "call", f"{label} failed ({e})")
                raise
        ms = round((time.time() - t0) * 1000)
        shown = "void" if result is None else result
        self.space.add_event("ok", "call", f"{label} -> {shown} ({ms} ms)")
        return {"result": result, "ms": ms}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        # static files are served from web/, whatever folder the server is started from
        super().__init__(*a, directory=WEB_DIR, **kw)

    def send_json(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def end_headers(self):
        """Web files are revalidated on every load, so a change to the UI shows after a refresh."""
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def read_json(self):
        """The JSON body of the request ({} if empty), or None if it is not valid JSON."""
        length = int(self.headers.get("Content-Length") or 0)
        try:
            return json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return None

    def do_GET(self):
        ide = self.server.ide
        url = urlparse(self.path)
        if url.path == "/api/state":
            self.send_json(200, dict(ide.space.snapshot(), meta=ide.meta(), runs=ide.runner.list()))
        elif url.path == "/api/runs":
            self.send_json(200, {"runs": ide.runner.list()})
        elif url.path == "/api/apps":
            self.send_json(200, ide.apps.list())
        elif url.path == "/api/apps/read":
            try:
                self.send_json(200, {"app": ide.apps.read(parse_qs(url.query).get("file", [""])[0])})
            except apps.AppError as e:
                self.send_json(404, {"ok": False, "error": str(e)})
        elif url.path == "/api/events":
            since = int(parse_qs(url.query).get("since", ["0"])[0] or 0)
            self.send_json(200, {"events": ide.space.events_since(since)})
        elif url.path.startswith("/api/"):
            self.send_json(404, {"error": "unknown endpoint"})
        else:
            super().do_GET()

    def do_POST(self):
        ide = self.server.ide
        url = urlparse(self.path)
        if url.path == "/api/rescan/cancel":
            ok = ide.space.cancel_scan()
            self.send_json(200 if ok else 409, {"ok": ok} if ok else {"ok": False, "error": "no rescan to cancel"})
        elif url.path == "/api/rescan":
            ide.space.reset()
            self.send_json(200, {"ok": True})
        elif url.path == "/api/check":
            body = self.read_json()
            if not isinstance(body, dict) or not isinstance(body.get("expr"), str):
                return self.send_json(400, {"ok": False, "error": "expr must be a string"})
            try:
                calls = runtime.check_expr(body["expr"])
                self.send_json(200, {"ok": True, "calls": [
                    {"thing": t, "service": n, "args": a} for t, n, a in calls]})
            except runtime.AppProblem as e:
                self.send_json(200, {"ok": False, "error": str(e)})
        elif url.path in ("/api/apps/activate", "/api/runs/stop", "/api/runs/clear"):
            body = self.read_json()
            if not isinstance(body, dict):
                return self.send_json(400, {"ok": False, "error": "invalid JSON"})
            try:
                if url.path == "/api/apps/activate":
                    app = body.get("app") or ide.apps.read(body.get("file", ""))
                    run = ide.runner.activate(app, body.get("file"))
                    self.send_json(200, {"ok": True, "run": run})
                elif url.path == "/api/runs/stop":
                    self.send_json(200, {"ok": True, "run": ide.runner.stop(body.get("id", ""))})
                else:
                    ide.runner.forget_finished()
                    self.send_json(200, {"ok": True})
            except (apps.AppError, runtime.AppProblem) as e:
                self.send_json(400, {"ok": False, "error": str(e)})
        elif url.path in ("/api/apps/save", "/api/apps/delete", "/api/workdir"):
            body = self.read_json()
            if not isinstance(body, dict):
                return self.send_json(400, {"ok": False, "error": "invalid JSON"})
            try:
                if url.path == "/api/apps/save":
                    folder, file = ide.apps.save(body.get("app"), body.get("file"), body.get("folder"),
                                                 bool(body.get("overwrite")))
                    ide.space.add_event("ok", "app", f"Saved {os.path.join(folder, file)}")
                    self.send_json(200, {"ok": True, "folder": folder, "file": file,
                                         "in_workdir": folder == ide.apps.workdir})
                elif url.path == "/api/apps/delete":
                    ide.apps.delete(body.get("file", ""))
                    ide.space.add_event("info", "app", f"Deleted {body.get('file')}")
                    self.send_json(200, {"ok": True})
                else:
                    path = ide.apps.set_workdir(body.get("path", ""))
                    ide.space.add_event("info", "app", f"Working folder is now {path}")
                    self.send_json(200, {"ok": True, "workdir": path})
            except apps.AppError as e:
                self.send_json(400, {"ok": False, "error": str(e)})
        elif url.path == "/api/address":
            body = self.read_json()
            if not isinstance(body, dict) or not body.get("thing"):
                return self.send_json(400, {"ok": False, "error": "thing is required"})
            try:
                ide.space.set_address(body["thing"], body.get("ip", ""))
                self.send_json(200, {"ok": True})
            except ValueError as e:
                self.send_json(400, {"ok": False, "error": str(e)})
        elif url.path == "/api/call":
            body = self.read_json()
            if not isinstance(body, dict):
                return self.send_json(400, {"error": "invalid JSON"})
            try:
                out = ide.call(body.get("thing", ""), body.get("service", ""), list(body.get("args") or []))
                self.send_json(200, dict(out, ok=True))
            except ValueError as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            except atlas.AtlasCallError as e:
                self.send_json(502, {"ok": False, "error": str(e)})
        else:
            self.send_json(404, {"error": "unknown endpoint"})

    def log_message(self, fmt, *args):  # quiet: the UI polls every second
        pass


def main():
    """Reads the options, starts the startup scan and serves the IDE forever."""
    p = argparse.ArgumentParser(description="Atlas IoT App IDE server")
    p.add_argument("--port", type=int, default=8000, help="HTTP port of the IDE (default 8000)")
    p.add_argument("--scan-timeout", type=float, default=discovery.DEFAULT_TIMEOUT_S,
                   help="longest startup scan, in seconds (default %(default)s)")
    p.add_argument("--thing-ip", action="append", default=[], metavar="THING=IP",
                   help="address of a thing, when the detected one is wrong; kept only while the IDE runs (repeatable)")
    p.add_argument("--apps-dir", help="Atlas working directory for the .iot apps (default: the last one used, "
                                      "or ~/AtlasApps)")
    args = p.parse_args()

    addresses = {}
    for item in args.thing_ip:
        thing, _, ip = item.partition("=")
        if not thing or not discovery.usable_ip(ip):
            p.error(f"--thing-ip expects THING=IP, got {item!r}")
        addresses[thing] = ip
    ide = IDE(args.port, args.scan_timeout, addresses, args.apps_dir)
    discovery.start(ide.space)
    server = ThreadingHTTPServer(("0.0.0.0", args.port), Handler)
    server.ide = ide
    print(f"Atlas IoT App IDE on http://{local_ip()}:{args.port}  (and http://localhost:{args.port})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print()
        sys.exit(0)


if __name__ == "__main__":
    main()
