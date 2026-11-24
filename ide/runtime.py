"""Requirement 4 (part): running apps (ACTIVATE, STOP, the status panel).

Each active app runs in its own thread and follows its flowchart:
  start      -> its "next" link
  service    -> calls the service on the thing; on success follows "next" (order-based
                relationship), on failure the app ends as "failed"
  condition  -> evaluates the expression, calling the services it names, and follows
                "true" or "false" (condition-based relationship)
  wait       -> waits, and STOP interrupts the wait at once
A block without the link to follow ends the app: it is "completed" (it ended by itself and
cannot be stopped). STOP sets a flag that the thread checks before every block, so a service
call in progress is finished first; the run then shows "stopped".

The runs live in memory only, so the status panel is empty every time the IDE starts.
"""
import re
import threading
import time

# ---------------------------------------------------------------- condition language
# The only parser of conditions: the editor asks the server to check a text (/api/check).
# Grammar:
#   expr := or ; or := and (OR and)* ; and := not (AND not)* ; not := NOT not | atom
#   atom := "(" expr ")" | call op number ; call := [Thing "."] Service "(" [int ("," int)*] ")"
#   op   := < <= > >= == !=     (AND OR NOT can also be written && || !)

_TOKEN = re.compile(r"\s*(<=|>=|==|!=|&&|\|\||[()<>!,.]|-?\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*)")
_OPS = {"<": lambda a, b: a < b, "<=": lambda a, b: a <= b, ">": lambda a, b: a > b,
        ">=": lambda a, b: a >= b, "==": lambda a, b: a == b, "!=": lambda a, b: a != b}


class AppProblem(ValueError):
    """The app cannot be run as it is."""


def parse_expr(text):
    """Tokenize and parse a condition expression string into an abstract syntax tree (AST)."""
    toks, pos, src = [], 0, text or ""
    while pos < len(src):
        m = _TOKEN.match(src, pos)
        if not m or m.end() == pos:
            if src[pos:].strip() == "":
                break
            raise AppProblem(f'unexpected "{src[pos:].strip()[0]}"')
        toks.append(m.group(1))
        pos = m.end()
    i = 0

    def peek():
        return toks[i] if i < len(toks) else None

    def word(w):
        return peek() is not None and peek().upper() == w

    def take():
        nonlocal i
        i += 1
        return toks[i - 1] if i - 1 < len(toks) else None

    def p_or():
        left = p_and()
        while word("OR") or peek() == "||":
            take()
            left = ("or", left, p_and())
        return left

    def p_and():
        left = p_not()
        while word("AND") or peek() == "&&":
            take()
            left = ("and", left, p_not())
        return left

    def p_not():
        if word("NOT") or peek() == "!":
            take()
            return ("not", p_not())
        return atom()

    def atom():
        if peek() == "(":
            take()
            e = p_or()
            if take() != ")":
                raise AppProblem('expected ")"')
            return e
        name = take()
        if not name or not re.match(r"[A-Za-z_]", name):
            raise AppProblem("expected a service call")
        thing = None
        if peek() == ".":
            take()
            thing, name = name, take()
        if take() != "(":
            raise AppProblem(f'{name}: expected "("')
        args = []
        if peek() != ")":
            while True:
                a = take()
                if not a or not re.fullmatch(r"-?\d+", a):
                    raise AppProblem(f"{name}: inputs must be whole numbers")
                args.append(int(a))
                if peek() == ",":
                    take()
                    continue
                break
        if take() != ")":
            raise AppProblem(f'{name}: expected ")"')
        op = take()
        if op not in _OPS:
            raise AppProblem(f"{name}(): expected a comparison")
        num = take()
        if not num or not re.fullmatch(r"-?\d+(\.\d+)?", num):
            raise AppProblem(f"{name}() {op}: expected a number")
        return ("cmp", (thing, name, args), op, float(num))

    ast = p_or()
    if i < len(toks):
        raise AppProblem(f'unexpected "{toks[i]}"')
    return ast


def check_expr(text):
    """The service calls (thing or None, service, args) of a condition text; AppProblem if it is wrong."""
    return calls_in(parse_expr(text))


def calls_in(ast):
    """Extract and return a list of all (thing, service, args) calls referenced in an AST."""
    if ast[0] == "cmp":
        return [ast[1]]
    return [c for part in ast[1:] for c in calls_in(part)]


# ---------------------------------------------------------------- runs

class Run:
    def __init__(self, rid, app, file):
        """Initialize runtime state and stop-event synchronization for a single app execution."""
        self.id = rid
        self.app = app
        self.name = app.get("name", "app")
        self.file = file
        self.started = time.time()
        self.ended = None
        self.status = "active"
        self.detail = ""          # why it ended, or what it is doing
        self.node = None          # block being run
        self.values = {}          # last result shown on each block
        self.seen = {}            # when each block last ran, so the editor can tell recent results from old ones
        self.steps = 0
        self.stop = threading.Event()
        self.thread = None

    def view(self):
        """Return a JSON-serializable dictionary representing the current state of the run."""
        return {"id": self.id, "name": self.name, "file": self.file, "started": self.started,
                "ended": self.ended, "status": self.status, "detail": self.detail,
                "node": self.node, "values": dict(self.values), "steps": self.steps,
                "ages": {k: round(time.time() - t, 2) for k, t in list(self.seen.items())}}


class Runner:
    """Starts, stops and lists app runs. call(thing, service, args) -> result is given by
    the server; resolve(thing, name) -> (thing_id, service_info) or raises KeyError."""

    def __init__(self, call, resolve, log):
        """Initialize the app runner with service call, service resolution, and logging callbacks."""
        self.call, self.resolve, self.log = call, resolve, log
        self.runs = {}
        self.lock = threading.Lock()
        self.seq = 0

    def list(self):
        """Return a thread-safe list of all app runs sorted by start time, newest first."""
        with self.lock:
            return [r.view() for r in sorted(self.runs.values(), key=lambda r: -r.started)]

    def check(self, app):
        """Validate an app's flowchart and return (nodes, links, start_id), or raise AppProblem."""
        nodes = {n.get("id"): n for n in app.get("nodes", [])}
        links = {(e.get("from"), e.get("port")): e.get("to") for e in app.get("edges", [])}
        starts = [n for n in nodes.values() if n.get("type") == "start"]
        if len(starts) != 1:
            raise AppProblem("An app needs exactly one Start block")
        for n in nodes.values():
            kind = n.get("type")
            if kind == "service":
                try:
                    _, svc = self.resolve(n.get("thing"), n.get("service"))
                except KeyError:
                    raise AppProblem(f"No thing offers {n.get('service')}")
                args = n.get("args") or []
                if len(args) != len(svc["inputs"]) or any(not re.fullmatch(r"-?\d+", str(a)) for a in args):
                    raise AppProblem(f"{n.get('service')}: every input needs a whole number")
            elif kind == "condition":
                n["_ast"] = parse_expr(n.get("expr"))
                for thing, name, args in calls_in(n["_ast"]):
                    try:
                        _, svc = self.resolve(thing, name)
                    except KeyError:
                        raise AppProblem(f"No thing offers {name}")
                    if svc["output"] == "void":
                        raise AppProblem(f"{name} returns no value to compare")
            elif kind == "wait":
                try:
                    if float(n.get("seconds")) < 0:
                        raise ValueError
                except (TypeError, ValueError):
                    raise AppProblem("A Wait block needs a number of seconds")
        if (starts[0]["id"], "next") not in links:
            raise AppProblem("Start isn't linked to any block")
        return nodes, links, starts[0]["id"]

    def activate(self, app, file=None):
        """Validate an app, register a new Run, and start its execution thread."""
        name = app.get("name", "app")
        with self.lock:
            for r in self.runs.values():
                if r.status == "active" and r.name == name:
                    raise AppProblem(f"{name} is already active")
        app = {**app, "nodes": [dict(n) for n in app.get("nodes", [])]}   # private copy for the run
        nodes, links, start = self.check(app)
        with self.lock:
            self.seq += 1
            run = Run(f"r{self.seq}", app, file)
            self.runs[run.id] = run
        run.thread = threading.Thread(target=self._run, args=(run, nodes, links, start),
                                      name=f"app-{name}", daemon=True)
        run.thread.start()
        self.log("ok", "app", f"{name} is active")
        return run.view()

    def stop(self, rid):
        """Signal an active app run to stop before its next block or interrupt an active wait."""
        with self.lock:
            run = self.runs.get(rid)
        if not run:
            raise AppProblem("unknown run")
        if run.status != "active":
            raise AppProblem(f"{run.name} is {run.status}, only active apps can be stopped")
        run.stop.set()
        run.detail = "stopping after this block"
        return run.view()

    def forget_finished(self):
        """Remove all non-active (completed, stopped, or failed) runs from memory."""
        with self.lock:
            for rid in [rid for rid, r in self.runs.items() if r.status != "active"]:
                del self.runs[rid]

    # ------------------------------------------------------------ the app thread

    def _evaluate(self, run, ast, shown):
        """Recursively evaluate a condition AST, invoking referenced services and recording outputs."""
        kind = ast[0]
        if kind == "or":
            return self._evaluate(run, ast[1], shown) or self._evaluate(run, ast[2], shown)
        if kind == "and":
            return self._evaluate(run, ast[1], shown) and self._evaluate(run, ast[2], shown)
        if kind == "not":
            return not self._evaluate(run, ast[1], shown)
        (thing, name, args), op, value = ast[1], ast[2], ast[3]
        tid, _ = self.resolve(thing, name)
        result = self.call(tid, name, args)
        try:
            number = float(result)
        except (TypeError, ValueError):
            raise RuntimeError(f"{name}() returned {result!r}, not a number")
        shown.append(f"{name}()={result}")
        return _OPS[op](number, value)

    def _run(self, run, nodes, links, current):
        """Execute the app flowchart step by step in a background thread until completion, stop, or failure."""
        
        def finish(status, detail):
            run.status, run.detail, run.ended, run.node = status, detail, time.time(), None
            self.log({"completed": "ok", "stopped": "info"}.get(status, "error"), "app", f"{run.name} {status}: {detail}")

        try:
            current = links.get((current, "next"))
            while current is not None:
                if run.stop.is_set():
                    return finish("stopped", "stopped by you")
                node = nodes.get(current)
                if node is None:
                    return finish("failed", "a link points to a missing block")
                run.node = current
                run.steps += 1
                run.seen[current] = time.time()
                kind = node.get("type")
                if kind == "service":
                    args = [int(a) for a in node.get("args") or []]
                    tid, _ = self.resolve(node.get("thing"), node.get("service"))
                    label = f"{node['service']}({', '.join(map(str, args))})"
                    try:
                        result = self.call(tid, node["service"], args)
                    except Exception as e:   # the order-based link is followed only on success
                        run.values[current] = "failed"
                        return finish("failed", f"{label} failed ({e})")
                    run.values[current] = "done" if result is None else str(result)
                    run.detail = f"{label} -> {'void' if result is None else result}"
                    self.log("info", "app", f"{run.name}: {run.detail}")
                    current = links.get((current, "next"))
                elif kind == "condition":
                    shown = []
                    try:
                        outcome = self._evaluate(run, node["_ast"], shown)
                    except Exception as e:
                        run.values[current] = "failed"
                        return finish("failed", f"condition {node.get('expr')!r} failed ({e})")
                    port = "true" if outcome else "false"
                    run.values[current] = port
                    run.detail = f"{node.get('expr')} is {port} ({', '.join(shown)})"
                    self.log("info", "app", f"{run.name}: {run.detail}")
                    current = links.get((current, port))
                elif kind == "wait":
                    secs = float(node.get("seconds") or 0)
                    run.detail = f"waiting {secs:g} s"
                    run.values[current] = f"{secs:g} s"
                    if run.stop.wait(secs):
                        return finish("stopped", "stopped by you")
                    current = links.get((current, "next"))
                else:
                    current = links.get((current, "next"))
            finish("completed", "last block reached, nothing to follow")
        except Exception as e:   # never leave a run "active" because of a bug
            finish("failed", f"unexpected error ({e})")
