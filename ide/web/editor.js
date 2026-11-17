"use strict";
/* Atlas IoT App IDE: Requirements 3 and 4 in the browser (Apps tab).

   The app editor is a flowchart on a canvas. Blocks:
     Start      where the app begins (exactly one)
     Service    calls one service of a thing, with its inputs        (Type 1 and 2: "then" links)
     Condition  tests the results of services, with AND / OR / NOT   (Type 3: true / false links)
     Wait       pauses for some seconds
   A link from a block's output to another block means "then". A Service link is followed only if
   the call succeeds (order-based relationship); a Condition has a true and a false output
   (condition-based relationship). A link back to an earlier block makes a loop.
   Relationships tweeted by the things can be dropped too: they become two linked blocks.

   The app manager lists the .iot apps of the Atlas working directory (served by the IDE server),
   opens them (double click), saves them (".iot" is added when missing), deletes them, imports an
   .iot file from this computer and exports the open app as an .iot file.

   Uses $, $$, esc, getJSON, post, ui, glyph, kindColour from app.js. */

const Editor = (() => {
  const GRID = 8, START_W = 120, NODE_W = 216;
  const FORMAT = "atlas-iot-app";
  const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

  const st = {
    app: null,         // the app being edited
    file: null,        // its file in the working directory (null: never saved there)
    folder: null,      // where it was last saved
    dirty: false,
    sel: null,         // { kind: "node" | "edge", id }
    view: { x: 60, y: 40, k: 1 },
    sizes: {},         // measured size of every node
    drag: null,        // current pointer gesture
    list: { workdir: "", apps: [] },
    lastData: "",
  };

  /* ------------------------------------------------------------ model */

  const uid = () => `n${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const snap = (v) => Math.round(v / GRID) * GRID;
  const nodeById = (id) => st.app.nodes.find((n) => n.id === id);

  function newApp(name = "NewApp") {
    return {
      format: FORMAT, version: 1, name, description: "", finalized: false,
      space: (ui.data && ui.data.spaces[0]) || "",
      nodes: [{ id: "start", type: "start", x: 0, y: 0 }], edges: [],
    };
  }

  function services() { return (ui.data && ui.data.services) || []; }

  // a service by name, optionally with its thing ("Thing.Service")
  function findService(thing, name) {
    const all = services().filter((s) => s.name === name && (!thing || s.thing === thing));
    if (all.length === 1) return { svc: all[0] };
    if (!all.length) return { error: `no thing offers ${thing ? `${thing}.` : ""}${name}` };
    return { error: `${name} is offered by several things: write Thing.${name}` };
  }

  function setEdge(from, port, to) {
    st.app.edges = st.app.edges.filter((e) => !(e.from === from && e.port === port));
    if (to) st.app.edges.push({ from, port, to });
  }

  function portsOf(n) {
    if (n.type === "condition") return ["true", "false"];
    return ["next"];
  }

  function touch() {
    st.dirty = true;
    renderBar();
    renderCanvas();
    renderChecks();
  }

  /* ------------------------------------------------------------ condition language
     expr  := or ;  or := and (OR and)* ;  and := not (AND not)* ;  not := NOT not | atom
     atom  := "(" expr ")" | call op number ;  call := [Thing "."] Service "(" [int ("," int)*] ")"
     op    := < <= > >= == !=   (AND OR NOT can also be written && || !) */

  function parseExpr(text) {
    const toks = [];
    const re = /\s*(<=|>=|==|!=|&&|\|\||[()<>!,.]|-?\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*)/y;
    let m, pos = 0;
    const src = text || "";
    while (pos < src.length) {
      re.lastIndex = pos;
      m = re.exec(src);
      if (!m || m[0].length === 0) {
        if (/^\s*$/.test(src.slice(pos))) break;
        throw new Error(`unexpected "${src.slice(pos).trim()[0]}"`);
      }
      toks.push(m[1]);
      pos = re.lastIndex;
    }
    let i = 0;
    const peek = () => toks[i];
    const word = (w) => peek() && peek().toUpperCase() === w;
    const eat = (t) => { if (peek() !== t) throw new Error(`expected "${t}"${peek() ? ` before "${peek()}"` : " at the end"}`); i++; };
    const calls = [];
    function or() {
      let left = and();
      while (word("OR") || peek() === "||") { i++; left = { op: "or", a: left, b: and() }; }
      return left;
    }
    function and() {
      let left = not();
      while (word("AND") || peek() === "&&") { i++; left = { op: "and", a: left, b: not() }; }
      return left;
    }
    function not() {
      if (word("NOT") || peek() === "!") { i++; return { op: "not", a: not() }; }
      return atom();
    }
    function atom() {
      if (peek() === "(") { i++; const e = or(); eat(")"); return e; }
      if (!/^[A-Za-z_]/.test(peek() || "")) throw new Error(peek() ? `expected a service call, found "${peek()}"` : "the condition is empty");
      let thing = null, name = toks[i++];
      if (peek() === ".") { i++; thing = name; name = toks[i++]; if (!/^[A-Za-z_]/.test(name || "")) throw new Error("expected a service name after the dot"); }
      eat("(");
      const args = [];
      if (peek() !== ")") {
        for (;;) {
          const a = toks[i++];
          if (!/^-?\d+$/.test(a || "")) throw new Error(`${name}: the inputs are whole numbers`);
          args.push(Number(a));
          if (peek() === ",") { i++; continue; }
          break;
        }
      }
      eat(")");
      const op = toks[i++];
      if (!["<", "<=", ">", ">=", "==", "!="].includes(op)) throw new Error(`${name}(): expected a comparison (<, <=, >, >=, ==, !=)`);
      const num = toks[i++];
      if (!/^-?\d+(\.\d+)?$/.test(num || "")) throw new Error(`${name}() ${op}: expected a number${num ? `, found "${num}"` : ""}`);
      const call = { thing, name, args };
      calls.push(call);
      return { op: "cmp", call, cmp: op, value: Number(num) };
    }
    const ast = or();
    if (i < toks.length) throw new Error(`unexpected "${toks[i]}"`);
    return { ast, calls };
  }

  /* ------------------------------------------------------------ validation */

  function validate() {
    const errs = [], warns = [];
    const add = (list, node, msg) => list.push({ node, msg });
    const a = st.app;
    if (!NAME_RE.test(a.name)) add(errs, null, "The app name starts with a letter and uses letters, digits, _ and - only (up to 32)");
    const starts = a.nodes.filter((n) => n.type === "start");
    if (starts.length !== 1) add(errs, null, "An app has exactly one Start block");
    for (const n of a.nodes) {
      if (n.type === "service") {
        const f = findService(n.thing, n.service);
        if (f.error) { add(errs, n.id, `${n.service}: ${f.error}`); continue; }
        const ins = f.svc.inputs;
        if ((n.args || []).length !== ins.length) add(errs, n.id, `${n.service} needs ${ins.length} input(s)`);
        ins.forEach((inp, k) => {
          const v = (n.args || [])[k];
          if (v === undefined || v === null || v === "" || !/^-?\d+$/.test(String(v))) add(errs, n.id, `${n.service}: ${inp.name} needs a whole number`);
        });
      } else if (n.type === "condition") {
        try {
          const { calls } = parseExpr(n.expr);
          for (const c of calls) {
            const f = findService(c.thing, c.name);
            if (f.error) add(errs, n.id, `Condition: ${f.error}`);
            else if (f.svc.output === "void") add(errs, n.id, `Condition: ${c.name} returns no value to compare`);
            else if (f.svc.inputs.length !== c.args.length) add(errs, n.id, `Condition: ${c.name} needs ${f.svc.inputs.length} input(s)`);
          }
        } catch (e) {
          add(errs, n.id, `Condition: ${e.message}`);
        }
        if (!a.edges.some((e) => e.from === n.id)) add(warns, n.id, "Condition with no link: the app ends here whatever the result");
      } else if (n.type === "wait") {
        if (!(Number(n.seconds) >= 0) || String(n.seconds).trim() === "") add(errs, n.id, "Wait needs a number of seconds (0 or more)");
      }
    }
    for (const e of a.edges) {
      if (!nodeById(e.from) || !nodeById(e.to)) add(errs, null, "A link points to a block that no longer exists");
    }
    // blocks the app can never reach from Start
    if (starts.length === 1) {
      const seen = new Set([starts[0].id]), todo = [starts[0].id];
      while (todo.length) {
        const id = todo.pop();
        for (const e of a.edges) if (e.from === id && !seen.has(e.to)) { seen.add(e.to); todo.push(e.to); }
      }
      for (const n of a.nodes) if (!seen.has(n.id)) add(warns, n.id, `${label(n)} is not reached from Start`);
      if (!a.edges.some((e) => e.from === starts[0].id)) add(errs, starts[0].id, "Link Start to the first block");
    }
    return { errs, warns };
  }

  function label(n) {
    if (n.type === "service") return n.service;
    if (n.type === "condition") return "A condition";
    if (n.type === "wait") return "A wait";
    return "Start";
  }

  /* ------------------------------------------------------------ running apps */

  const runs = () => (ui.data && ui.data.runs) || [];
  const activeRun = (name) => runs().find((r) => r.status === "active" && r.name === name);

  async function activate(body, name) {
    try {
      await post("/api/apps/activate", body);
      toast(`${name} is active: follow it in Running apps and in the console`);
    } catch (e) {
      toast(`${name} cannot run: ${e.message}`, "err");
    }
    ui.data = await getJSON("/api/state").catch(() => ui.data);
    if (ui.data) render();
  }

  async function runFromEditor() {
    const r = activeRun(st.app.name);
    if (r) return stopRun(r.id);
    const { errs } = validate();
    if (errs.length) {
      st.sel = null; renderInspector();
      return toast(`Fix ${errs.length} problem${errs.length > 1 ? "s" : ""} before running the app: see the list on the right`, "err");
    }
    activate({ app: st.app, file: st.file }, st.app.name);
  }

  // the block being run glows, every block shows its last result
  function updateLive() {
    if (!st.app) return;
    const r = activeRun(st.app.name) || runs().find((x) => x.name === st.app.name);
    $$("#nodes .node").forEach((el) => {
      const id = el.dataset.id;
      el.classList.toggle("running", Boolean(r && r.status === "active" && r.node === id));
      const v = el.querySelector(".n-val");
      const val = r && r.values ? r.values[id] : undefined;
      v.textContent = val === undefined ? "" : val;
      v.hidden = val === undefined;
    });
    const btn = $("#ed-run"), on = Boolean(activeRun(st.app.name));
    if (btn.dataset.state !== String(on)) {
      btn.dataset.state = String(on);
      btn.innerHTML = on ? `${icon("stop")}Stop` : `${icon("play")}Activate`;
      btn.title = on ? "Stop this app" : "Run this app now (the version in the editor, saved or not)";
    }
  }

  /* ------------------------------------------------------------ apps list (home) */

  async function refreshList() {
    try {
      st.list = await getJSON("/api/apps");
    } catch (e) {
      st.list = { workdir: "", apps: [], error: e.message };
    }
    $("#n-apps").textContent = st.list.apps.length;
    renderHome();
  }

  function renderHome() {
    $("#workdir").textContent = st.list.workdir || "unknown";
    const box = $("#apps-list");
    if (st.list.error) {
      box.innerHTML = `<div class="empty"><h3>The apps cannot be listed</h3><p>${esc(st.list.error)}</p></div>`;
      return;
    }
    if (!st.list.apps.length) {
      box.innerHTML = `<div class="apps-empty">
        <h3>No apps in this folder yet</h3>
        <p>Start a new app, or open an .iot file saved before. Apps you save here are listed on this page.</p>
        <div class="apps-actions"><button class="btn" data-home="new">${icon("plus")}New app</button><button class="btn quiet" data-home="import">${icon("folder-open")}Open an .iot file</button></div>
      </div>`;
      return;
    }
    box.innerHTML = `<p class="apps-tip">Double-click an app to open it in the editor</p>
      <div class="sheet"><table class="grid apps-table">
      <thead><tr><th>App</th><th>File</th><th>Blocks</th><th>State</th><th>Saved</th><th><span class="sr">Actions</span></th></tr></thead>
      <tbody>${st.list.apps.map((a) => `<tr class="app-row" tabindex="0" data-file="${esc(a.file)}">
        <td class="name">${esc(a.name)}<span class="sub">${esc(a.error || a.description || "")}</span></td>
        <td><code>${esc(a.file)}</code></td>
        <td>${a.error ? "" : a.nodes}</td>
        <td>${a.error ? '<span class="bad">Cannot be read</span>' : activeRun(a.name) ? '<span class="run-badge">Active</span>' : a.finalized ? '<span class="good">Finalized</span>' : "Draft"}</td>
        <td class="sub-cell">${new Date(a.modified * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</td>
        <td class="row-actions">
          ${a.error ? "" : activeRun(a.name)
            ? `<button class="btn quiet small" data-stop-run="${esc(activeRun(a.name).id)}" title="Stop ${esc(a.name)}">${icon("stop")}Stop</button>`
            : `<button class="btn quiet small" data-activate="${esc(a.file)}" data-name="${esc(a.name)}" title="Run ${esc(a.name)}">${icon("play")}Activate</button>`}
          ${a.error ? "" : `<button class="btn quiet small icon-only" data-open="${esc(a.file)}" title="Open in the editor" aria-label="Open ${esc(a.file)}">${icon("pencil")}</button>
          <button class="btn quiet small icon-only" data-export-file="${esc(a.file)}" title="Export: download the .iot file" aria-label="Export ${esc(a.file)}">${icon("download")}</button>`}
          <button class="btn quiet small danger icon-only" data-delete="${esc(a.file)}" title="Delete the file" aria-label="Delete ${esc(a.file)}">${icon("trash")}</button>
        </td></tr>`).join("")}</tbody></table></div>`;
  }

  async function openFile(file) {
    if (!(await leaveEditor())) return;
    try {
      const { app } = await getJSON(`/api/apps/read?file=${encodeURIComponent(file)}`);
      load(app, file, st.list.workdir);
    } catch (e) {
      toast(e.message, "err");
    }
  }

  async function exportFile(file) {
    try {
      const { app } = await getJSON(`/api/apps/read?file=${encodeURIComponent(file)}`);
      download(app, file);
    } catch (e) {
      toast(e.message, "err");
    }
  }

  async function deleteFile(file) {
    const ok = await ask({ title: `Delete ${file}?`, text: `The file is removed from ${st.list.workdir}. This cannot be undone.`, ok: "Delete", danger: true });
    if (!ok) return;
    try {
      await post("/api/apps/delete", { file });
      if (st.file === file && st.folder === st.list.workdir) { st.file = null; st.dirty = true; renderBar(); }
      toast(`Deleted ${file}`);
    } catch (e) {
      toast(e.message, "err");
    }
    refreshList();
  }

  async function changeWorkdir() {
    const r = await ask({ title: "Atlas working directory", text: "The folder where the IDE lists, saves and opens the .iot apps. It is created if it does not exist.",
      fields: [{ name: "path", label: "Folder", value: st.list.workdir }], ok: "Use this folder" });
    if (!r) return;
    try {
      await post("/api/workdir", { path: r.path });
      toast("Working directory changed");
    } catch (e) {
      toast(e.message, "err");
    }
    refreshList();
  }

  function importFile(input) {
    const f = input.files && input.files[0];
    input.value = "";
    if (!f) return;
    const reader = new FileReader();
    reader.onload = async () => {
      let app;
      try {
        app = JSON.parse(reader.result);
        if (!app || app.format !== FORMAT || !Array.isArray(app.nodes) || !Array.isArray(app.edges)) throw new Error("not an Atlas IoT app");
      } catch (e) {
        return toast(`${f.name} cannot be opened: ${e.message}`, "err");
      }
      if (!(await leaveEditor())) return;
      load(app, null, null);
      st.dirty = true;
      renderBar();
      toast(`Opened ${f.name}. Save it to keep it in the working directory`);
    };
    reader.readAsText(f);
  }

  function download(app, file) {
    const name = file ? (file.endsWith(".iot") ? file : `${file}.iot`) : `${app.name}.iot`;
    const blob = new Blob([JSON.stringify(app, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    toast(`Exported ${name}`);
  }

  /* ------------------------------------------------------------ editor open / save */

  function load(app, file, folder) {
    st.app = JSON.parse(JSON.stringify(app));
    if (!st.app.nodes.some((n) => n.type === "start")) st.app.nodes.unshift({ id: "start", type: "start", x: 0, y: 0 });
    st.file = file; st.folder = folder; st.dirty = false; st.sel = null;
    $("#apps-home").hidden = true;
    $("#editor").hidden = false;
    $("#main").classList.add("editing");
    renderPalette(true);
    renderBar();
    renderCanvas();
    renderInspector();
    renderChecks();
    requestAnimationFrame(fit);
  }

  async function leaveEditor() {
    if (!st.app || !st.dirty) return true;
    return ask({ title: "Leave without saving?", text: `${st.app.name} has changes that are not saved.`, ok: "Discard changes", danger: true });
  }

  async function close() {
    if (!(await leaveEditor())) return;
    st.app = null; st.dirty = false;
    $("#editor").hidden = true;
    $("#apps-home").hidden = false;
    $("#main").classList.remove("editing");
    refreshList();
  }

  // inWorkdir: save in the Atlas working directory (Finalize does, so the app shows in the Apps list)
  async function save(asNew = false, inWorkdir = false) {
    const a = st.app;
    if (!NAME_RE.test(a.name)) { toast("Give the app a valid name first: a letter, then letters, digits, _ or -", "err"); $("#ed-name").focus(); return false; }
    const workdir = st.list.workdir;
    let file = st.file, folder = st.folder, overwrite = true;
    const elsewhere = folder && folder !== workdir;
    if (!file || asNew || (inWorkdir && elsewhere)) {
      const fields = [{ name: "file", label: "File name", value: (file || a.name).replace(/\.iot$/, "") }];
      if (!inWorkdir) fields.unshift({ name: "folder", label: "Folder", value: folder || workdir });
      const r = await ask({
        title: inWorkdir ? `Finalize ${a.name}` : asNew ? "Save as" : `Save ${a.name}`,
        text: inWorkdir
          ? `The app is saved in the Atlas working directory (${workdir}) and listed in the Apps tab. ".iot" is added to the file name unless it already ends with it.`
          : "\".iot\" is added to the file name unless it already ends with it, so \"name.ext\" becomes \"name.ext.iot\". The Apps tab lists the apps of the Atlas working directory only.",
        fields, ok: inWorkdir ? "Finalize" : "Save" });
      if (!r) return false;
      file = r.file; folder = inWorkdir ? workdir : r.folder; overwrite = false;
    }
    a.space = a.space || (ui.data && ui.data.spaces[0]) || "";
    for (;;) {
      try {
        const out = await post("/api/apps/save", { app: a, file, folder, overwrite });
        st.file = out.file; st.folder = out.folder; st.dirty = false;
        renderBar();
        if (out.in_workdir) toast(`Saved ${out.file}`);
        else toast(`Saved ${out.file} in ${out.folder}. That is not the Atlas working directory, so the app is not in the Apps list: Finalize saves it there`, "warn");
        refreshList();
        return true;
      } catch (e) {
        if (!overwrite && /already exists/.test(e.message)) {
          const again = await ask({ title: "Replace the file?", text: e.message, ok: "Replace", danger: true });
          if (!again) return false;
          overwrite = true;
          continue;
        }
        toast(e.message, "err");
        return false;
      }
    }
  }

  async function finalize() {
    const { errs } = validate();
    if (errs.length) {
      st.sel = null;
      renderInspector();
      renderChecks();
      toast(`Fix ${errs.length} problem${errs.length > 1 ? "s" : ""} before finalizing: see the list on the right`, "err");
      return;
    }
    const was = st.app.finalized;
    st.app.finalized = true;
    if (await save(false, true)) toast(`${st.app.name} is finalized and listed in the Apps tab (${st.file})`);
    else st.app.finalized = was;
  }

  async function clearApp() {
    const ok = await ask({ title: "Clear the editor?", text: "Every block and link is removed; only Start stays.", ok: "Clear", danger: true });
    if (!ok) return;
    const start = st.app.nodes.find((n) => n.type === "start") || { id: "start", type: "start", x: 0, y: 0 };
    st.app.nodes = [start]; st.app.edges = []; st.sel = null; st.app.finalized = false;
    renderInspector();
    touch();
  }

  /* ------------------------------------------------------------ rendering: bar and palette */

  function renderBar() {
    if (!st.app) return;
    const name = $("#ed-name");
    if (document.activeElement !== name) name.value = st.app.name;
    name.classList.toggle("invalid", !NAME_RE.test(st.app.name));
    const where = st.file ? (st.folder && st.folder !== st.list.workdir ? `${st.folder}/${st.file}` : st.file) : "not saved yet";
    $("#ed-file").innerHTML = `<code>${esc(where)}</code>${st.dirty ? ' <span class="dot-dirty" title="Unsaved changes">unsaved changes</span>' : ""}${st.app.finalized ? ' <span class="good">finalized</span>' : ""}`;
  }

  function renderPalette(force) {
    const d = ui.data;
    const sig = JSON.stringify(d ? [d.services.map((s) => [s.thing, s.name, s.type]), d.relationships.map((r) => [r.name, r.kind])] : []);
    if (!force && sig === st.lastData) return false;
    st.lastData = sig;
    const svcs = services().slice().sort((a, b) => a.name.localeCompare(b.name));
    const types = [...new Set(svcs.map((s) => s.type))].sort();
    const rels = (d && d.relationships) || [];
    const item = (data, html, title) => `<div class="pal-item" draggable="true" tabindex="0" data-pal='${esc(JSON.stringify(data))}' title="${esc(title)}">${html}</div>`;
    $("#palette").innerHTML = `
      <h3>Blocks</h3>
      ${item({ type: "condition" }, '<span class="pal-mark cond"></span>Condition', "Tests service results with <, >, ==, AND, OR, NOT")}
      ${item({ type: "wait" }, '<span class="pal-mark wait"></span>Wait', "Pauses the app for some seconds")}
      ${types.map((ty) => `<h3>${esc(ty)} services</h3>${svcs.filter((s) => s.type === ty).map((s) =>
        item({ type: "service", thing: s.thing, service: s.name }, `${glyph(s.type)}<code>${esc(s.name)}</code>`, s.description)).join("")}`).join("")}
      ${rels.length ? `<h3>Relationships</h3>${rels.map((r) =>
        item({ type: "relationship", thing: r.thing, name: r.name, kind: r.kind, first: r.first, second: r.second },
          `<span class="pal-mark rel ${r.kind}"></span><span><code>${esc(r.name)}</code><span class="pal-sub">${esc(r.first)} ${r.kind === "order" ? "then" : "if, then"} ${esc(r.second)}</span></span>`,
          r.description)).join("")}` : ""}
      ${!svcs.length ? '<p class="pal-empty">No services discovered yet</p>' : ""}`;
    return true;
  }

  /* ------------------------------------------------------------ rendering: canvas */

  function nodeHTML(n, errIds) {
    const cls = `node n-${n.type}${st.sel && st.sel.kind === "node" && st.sel.id === n.id ? " sel" : ""}${errIds.has(n.id) ? " err" : ""}`;
    let head = "", body = "";
    if (n.type === "start") {
      head = "Start";
    } else if (n.type === "service") {
      const f = findService(n.thing, n.service);
      const s = f.svc;
      head = `${s ? glyph(s.type) : ""}<code>${esc(n.service)}</code>`;
      const ins = s ? s.inputs : [];
      body = `<span class="n-sub">${esc(s ? s.entity_name : "not in the space")}${s && s.output !== "void" ? `, returns ${esc(s.output)}` : ""}</span>
        ${ins.map((inp, k) => `<span class="n-arg">${esc(inp.name)} = <b>${esc((n.args || [])[k] ?? "?")}</b></span>`).join("")}`;
    } else if (n.type === "condition") {
      head = "Condition";
      body = `<code class="n-expr">${esc(n.expr || "write a condition")}</code>`;
    } else if (n.type === "wait") {
      head = "Wait";
      body = `<span class="n-arg"><b>${esc(n.seconds ?? "?")}</b> s</span>`;
    }
    const ports = portsOf(n).map((p) => `<span class="port out p-${p}" data-port="${p}" title="Drag to link: ${p === "next" ? "then" : `if ${p}`}">${p === "next" ? "" : `<i>${p}</i>`}</span>`).join("");
    return `<div class="${cls}" data-id="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px">
      ${n.type !== "start" ? '<span class="port in"></span>' : ""}
      <div class="n-head">${head}</div>${body ? `<div class="n-body">${body}</div>` : ""}<span class="n-val" hidden></span>${ports}</div>`;
  }

  function renderCanvas() {
    if (!st.app) return;
    const { errs } = validate();
    const errIds = new Set(errs.map((e) => e.node).filter(Boolean));
    $("#nodes").innerHTML = st.app.nodes.map((n) => nodeHTML(n, errIds)).join("");
    st.sizes = {};
    $$("#nodes .node").forEach((el) => { st.sizes[el.dataset.id] = { w: el.offsetWidth, h: el.offsetHeight }; });
    renderEdges();
    applyView();
    updateLive();
    $("#ed-hint").hidden = st.app.nodes.length > 1;
  }

  function portPoint(n, port) {
    const s = st.sizes[n.id] || { w: NODE_W, h: 60 };
    const x = port === "true" ? n.x + s.w * 0.28 : port === "false" ? n.x + s.w * 0.72 : n.x + s.w / 2;
    return [x, n.y + s.h];
  }
  const inPoint = (n) => [n.x + (st.sizes[n.id] || { w: NODE_W }).w / 2, n.y];

  function rounded(points, r = 14) {   // a polyline with rounded corners
    let d = `M${points[0][0]},${points[0][1]}`;
    for (let i = 1; i < points.length - 1; i++) {
      const [x0, y0] = points[i - 1], [x1, y1] = points[i], [x2, y2] = points[i + 1];
      const d1 = Math.hypot(x1 - x0, y1 - y0), d2 = Math.hypot(x2 - x1, y2 - y1);
      const rr = Math.min(r, d1 / 2, d2 / 2);
      const ax = x1 - ((x1 - x0) / d1) * rr, ay = y1 - ((y1 - y0) / d1) * rr;
      const bx = x1 + ((x2 - x1) / d2) * rr, by = y1 + ((y2 - y1) / d2) * rr;
      d += ` L${ax},${ay} Q${x1},${y1} ${bx},${by}`;
    }
    const last = points[points.length - 1];
    return `${d} L${last[0]},${last[1]}`;
  }

  function edgePath(a, port, b) {
    const [sx, sy] = portPoint(a, port), [tx, ty] = inPoint(b);
    if (ty > sy + 24) {
      const c = Math.max(32, (ty - sy) / 2);
      return `M${sx},${sy} C${sx},${sy + c} ${tx},${ty - c} ${tx},${ty}`;
    }
    // a link back up (a loop): around the right side of every block between the two ends
    let right = -Infinity;
    for (const n of st.app.nodes) {
      const s = st.sizes[n.id] || { w: NODE_W, h: 60 };
      if (n.y + s.h >= ty - 24 && n.y <= sy + 24) right = Math.max(right, n.x + s.w);
    }
    const side = right + 40 + (port === "false" ? 16 : 0);
    return rounded([[sx, sy], [sx, sy + 24], [side, sy + 24], [side, ty - 24], [tx, ty - 24], [tx, ty]]);
  }

  function renderEdges() {
    const out = [`<defs><marker id="ed-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto">
      <path d="M0 1L9 5L0 9z" class="arrow"/></marker></defs>`];
    for (const e of st.app.edges) {
      const a = nodeById(e.from), b = nodeById(e.to);
      if (!a || !b) continue;
      const d = edgePath(a, e.port, b);
      const sel = st.sel && st.sel.kind === "edge" && st.sel.id === `${e.from}:${e.port}` ? " sel" : "";
      out.push(`<g class="edge e-${e.port}${sel}" data-edge="${esc(e.from)}:${esc(e.port)}">
        <path class="hit" d="${d}"/><path class="line" d="${d}" marker-end="url(#ed-arrow)"/></g>`);
    }
    if (st.drag && st.drag.kind === "link") {
      const a = nodeById(st.drag.from), [sx, sy] = portPoint(a, st.drag.port), [tx, ty] = st.drag.to;
      out.push(`<path class="temp" d="M${sx},${sy} C${sx},${sy + 60} ${tx},${ty - 60} ${tx},${ty}"/>`);
    }
    $("#edges").innerHTML = out.join("");
  }

  function applyView() {
    const v = st.view, c = $("#canvas");
    $("#world").style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.k})`;
    c.style.backgroundSize = `${24 * v.k}px ${24 * v.k}px`;
    c.style.backgroundPosition = `${v.x}px ${v.y}px`;
    $("#zoom-level").textContent = `${Math.round(v.k * 100)}%`;
  }

  function toWorld(clientX, clientY) {
    const r = $("#canvas").getBoundingClientRect();
    return [(clientX - r.left - st.view.x) / st.view.k, (clientY - r.top - st.view.y) / st.view.k];
  }

  function zoomAt(k, cx, cy) {
    const v = st.view, r = $("#canvas").getBoundingClientRect();
    k = Math.min(2, Math.max(0.4, k));
    const px = cx - r.left, py = cy - r.top;
    v.x = px - ((px - v.x) * k) / v.k;
    v.y = py - ((py - v.y) * k) / v.k;
    v.k = k;
    applyView();
  }

  function fit() {
    if (!st.app || !st.app.nodes.length) return;
    const r = $("#canvas").getBoundingClientRect();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of st.app.nodes) {
      const s = st.sizes[n.id] || { w: NODE_W, h: 60 };
      x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + s.w + 60); y1 = Math.max(y1, n.y + s.h + 40);
    }
    const k = Math.min(1.2, Math.max(0.4, Math.min((r.width - 80) / (x1 - x0), (r.height - 80) / (y1 - y0))));
    st.view = { k, x: (r.width - (x1 - x0) * k) / 2 - x0 * k, y: Math.max(32, (r.height - (y1 - y0) * k) / 2) - y0 * k };
    applyView();
  }

  /* ------------------------------------------------------------ rendering: inspector */

  function renderInspector() {
    const box = $("#inspector");
    if (!st.app) { box.innerHTML = ""; return; }
    const n = st.sel && st.sel.kind === "node" ? nodeById(st.sel.id) : null;
    const e = st.sel && st.sel.kind === "edge" ? st.app.edges.find((x) => `${x.from}:${x.port}` === st.sel.id) : null;
    let html = "";
    if (n) {
      html += `<h3>${n.type === "service" ? `<code>${esc(n.service)}</code>` : esc(label(n))}</h3>`;
      if (n.type === "start") {
        html += '<p class="insp-note">The app begins here. Link it to the first block.</p>';
      } else if (n.type === "service") {
        const f = findService(n.thing, n.service);
        if (f.svc) {
          html += `<p class="insp-note">${esc(f.svc.description)}</p><dl class="insp-facts"><dt>Thing</dt><dd><code>${esc(n.thing)}</code></dd>
            <dt>Entity</dt><dd>${esc(f.svc.entity_name)}</dd><dt>Type</dt><dd>${esc(f.svc.type)}</dd><dt>Returns</dt><dd><code>${esc(f.svc.output)}</code></dd></dl>`;
          html += f.svc.inputs.map((inp, k) => `<label class="field"><span>${esc(inp.name)} <i>${esc(inp.type)}</i></span>
            <input type="number" step="1" data-arg="${k}" value="${esc((n.args || [])[k] ?? "")}"></label>`).join("");
          html += '<p class="insp-note">Its output link is followed only if the call succeeds.</p>';
        } else {
          html += `<p class="insp-note bad">${esc(f.error)}. This block came from another space or the thing is off.</p>`;
        }
      } else if (n.type === "condition") {
        html += `<label class="field"><span>Condition</span>
          <textarea data-expr rows="3" spellcheck="false">${esc(n.expr || "")}</textarea></label>
          <p class="insp-note">Compare the result of services, for example<br><code>Read_Temp() &gt; 28</code><br>
          <code>Read_Sun() &lt; 60 AND NOT Read_Temp() &gt;= 35</code><br>Operators: &lt; &lt;= &gt; &gt;= == != , AND, OR, NOT, ( ).
          The services are called when the block is reached. Link <b>true</b> and <b>false</b> to the blocks that follow.</p>`;
      } else if (n.type === "wait") {
        html += `<label class="field"><span>Seconds</span><input type="number" min="0" step="0.5" data-seconds value="${esc(n.seconds ?? "")}"></label>`;
      }
      if (n.type !== "start") html += `<button class="btn quiet small danger" data-del-node>${icon("trash")}Delete block</button>`;
    } else if (e) {
      const a = nodeById(e.from), b = nodeById(e.to);
      html += `<h3>Link</h3><p class="insp-note">${esc(label(a))} ${e.port === "next" ? "then" : `if ${e.port}`} ${esc(label(b))}</p>
        <button class="btn quiet small danger" data-del-edge>${icon("trash")}Delete link</button>`;
    } else {
      html += `<h3>App</h3>
        <label class="field"><span>Description</span><textarea data-desc rows="3">${esc(st.app.description || "")}</textarea></label>
        <p class="insp-note">Select a block or a link to edit it. Delete removes the selection, the mouse wheel zooms, dragging the background moves the view.</p>`;
    }
    html += '<div id="checks"></div>';
    box.innerHTML = html;
    renderChecks();
  }

  function renderChecks() {
    const box = $("#checks");
    if (!box || !st.app) return;
    const { errs, warns } = validate();
    const item = (x, cls) => `<li class="${cls}"${x.node ? ` data-goto-node="${esc(x.node)}"` : ""}>${esc(x.msg)}</li>`;
    box.innerHTML = `<h4>Check</h4>${!errs.length && !warns.length ? '<p class="good">Ready to finalize</p>'
      : `<ul class="checks">${errs.map((x) => item(x, "c-err")).join("")}${warns.map((x) => item(x, "c-warn")).join("")}</ul>`}`;
  }

  function select(sel) {
    st.sel = sel;
    renderCanvas();
    renderInspector();
  }

  /* ------------------------------------------------------------ adding blocks */

  function addFromPalette(data, x, y, linkAfterSelected = false) {
    const a = st.app;
    let first = null;
    if (data.type === "service") {
      const f = findService(data.thing, data.service);
      first = { id: uid(), type: "service", thing: data.thing, service: data.service, args: f.svc ? f.svc.inputs.map(() => "") : [], x, y };
      a.nodes.push(first);
    } else if (data.type === "condition") {
      first = { id: uid(), type: "condition", expr: "", x, y };
      a.nodes.push(first);
    } else if (data.type === "wait") {
      first = { id: uid(), type: "wait", seconds: 1, x, y };
      a.nodes.push(first);
    } else if (data.type === "relationship") {
      const sB = findService(data.thing, data.second).svc;
      const b = { id: uid(), type: "service", thing: data.thing, service: data.second, args: sB ? sB.inputs.map(() => "") : [], x, y: y + 160 };
      if (data.kind === "order") {
        const sA = findService(data.thing, data.first).svc;
        first = { id: uid(), type: "service", thing: data.thing, service: data.first, args: sA ? sA.inputs.map(() => "") : [], x, y };
        a.nodes.push(first, b);
        setEdge(first.id, "next", b.id);
      } else {
        first = { id: uid(), type: "condition", expr: `${data.first}() > N`, x, y };
        b.x = x - 40;
        a.nodes.push(first, b);
        setEdge(first.id, "true", b.id);
      }
    }
    if (!first) return;
    // a block added with a click (not dragged to a place) goes after the selected one, if its output is free
    const prev = linkAfterSelected && st.sel && st.sel.kind === "node" ? nodeById(st.sel.id) : null;
    if (prev && portsOf(prev).length === 1 && !a.edges.some((e) => e.from === prev.id) && data.type !== "relationship" && prev.id !== first.id) {
      setEdge(prev.id, "next", first.id);
    }
    st.sel = { kind: "node", id: first.id };
    touch();
    renderInspector();
  }

  function addAtCentre(data) {
    const r = $("#canvas").getBoundingClientRect();
    const sel = st.sel && st.sel.kind === "node" ? nodeById(st.sel.id) : null;
    const [x, y] = sel ? [sel.x, sel.y + (st.sizes[sel.id] || { h: 60 }).h + 72] : toWorld(r.left + r.width / 2 - NODE_W / 2, r.top + r.height / 3);
    addFromPalette(data, snap(x), snap(y), true);
  }

  function deleteSelection() {
    if (!st.sel) return;
    if (st.sel.kind === "node") {
      const n = nodeById(st.sel.id);
      if (!n) return;
      if (n.type === "start") { toast("Start cannot be deleted: every app has one", "err"); return; }
      st.app.nodes = st.app.nodes.filter((x) => x.id !== n.id);
      st.app.edges = st.app.edges.filter((e) => e.from !== n.id && e.to !== n.id);
    } else {
      st.app.edges = st.app.edges.filter((e) => `${e.from}:${e.port}` !== st.sel.id);
    }
    st.sel = null;
    renderInspector();
    touch();
  }

  /* ------------------------------------------------------------ pointer gestures */

  function onPointerDown(ev) {
    if (ev.button !== 0) return;
    const port = ev.target.closest(".port.out");
    const node = ev.target.closest(".node");
    const edge = ev.target.closest(".edge");
    const [wx, wy] = toWorld(ev.clientX, ev.clientY);
    if (port && node) {
      st.drag = { kind: "link", from: node.dataset.id, port: port.dataset.port, to: [wx, wy] };
    } else if (node) {
      const n = nodeById(node.dataset.id);
      if (!st.sel || st.sel.id !== n.id) select({ kind: "node", id: n.id });
      st.drag = { kind: "move", id: n.id, dx: wx - n.x, dy: wy - n.y, moved: false };
    } else if (edge) {
      select({ kind: "edge", id: edge.dataset.edge });
      return;
    } else {
      st.drag = { kind: "pan", x: ev.clientX, y: ev.clientY, vx: st.view.x, vy: st.view.y, moved: false };
    }
    try { $("#canvas").setPointerCapture(ev.pointerId); } catch (e) { /* not available for this pointer */ }
    ev.preventDefault();
    $("#canvas").focus({ preventScroll: true });
  }

  function onPointerMove(ev) {
    const d = st.drag;
    if (!d) return;
    const [wx, wy] = toWorld(ev.clientX, ev.clientY);
    if (d.kind === "link") {
      d.to = [wx, wy];
      renderEdges();
      $$("#nodes .node.drop").forEach((x) => x.classList.remove("drop"));
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".node");
      if (over && over.dataset.id !== d.from && !over.classList.contains("n-start")) over.classList.add("drop");
    } else if (d.kind === "move") {
      const n = nodeById(d.id);
      n.x = wx - d.dx; n.y = wy - d.dy; d.moved = true;
      const el = $(`#nodes .node[data-id="${CSS.escape(n.id)}"]`);
      el.style.left = `${n.x}px`; el.style.top = `${n.y}px`;
      renderEdges();
    } else if (d.kind === "pan") {
      st.view.x = d.vx + ev.clientX - d.x;
      st.view.y = d.vy + ev.clientY - d.y;
      d.moved = d.moved || Math.abs(ev.clientX - d.x) + Math.abs(ev.clientY - d.y) > 3;
      applyView();
    }
  }

  function onPointerUp(ev) {
    const d = st.drag;
    st.drag = null;
    if (!d) return;
    if (d.kind === "link") {
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".node");
      if (over && over.dataset.id !== d.from && !over.classList.contains("n-start")) {
        setEdge(d.from, d.port, over.dataset.id);
        touch();
      } else {
        renderEdges();
      }
    } else if (d.kind === "move" && d.moved) {
      const n = nodeById(d.id);
      n.x = snap(n.x); n.y = snap(n.y);
      touch();
    } else if (d.kind === "pan" && !d.moved && st.sel) {
      select(null);
    }
  }

  /* ------------------------------------------------------------ dialogs and toasts */

  function ask({ title, text = "", fields = [], ok = "OK", cancel = "Cancel", danger = false }) {
    const dlg = $("#dlg");
    dlg.innerHTML = `<form method="dialog" class="dlg-body">
      <h2>${esc(title)}</h2>${text ? `<p>${esc(text)}</p>` : ""}
      ${fields.map((f) => `<label class="field"><span>${esc(f.label)}</span><input name="${esc(f.name)}" value="${esc(f.value || "")}" spellcheck="false" autocomplete="off"></label>`).join("")}
      <div class="dlg-actions"><button class="btn${danger ? " danger-fill" : ""}" value="ok" type="submit">${esc(ok)}</button>
      <button class="btn quiet" value="cancel" type="submit" formnovalidate>${esc(cancel)}</button></div></form>`;
    return new Promise((resolve) => {
      dlg.onclose = () => {
        if (dlg.returnValue !== "ok") return resolve(null);
        const out = {};
        $$("input", dlg).forEach((i) => { out[i.name] = i.value.trim(); });
        resolve(fields.length ? out : true);
      };
      dlg.returnValue = "";
      dlg.showModal();
      ($("input", dlg) || $('button[value="ok"]', dlg)).focus();
    });
  }

  let toastTimer = null;
  function toast(msg, kind = "ok") {
    const t = $("#toast");
    t.textContent = msg;
    t.className = `toast show ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = "toast"; }, kind === "ok" ? 2800 : 6000);
  }

  /* ------------------------------------------------------------ events */

  function bind() {
    $("#app-new").addEventListener("click", async () => { if (await leaveEditor()) load(newApp(), null, null); });
    $("#app-import").addEventListener("click", () => $("#app-import-file").click());
    $("#app-import-file").addEventListener("change", (ev) => importFile(ev.target));
    $("#workdir-change").addEventListener("click", changeWorkdir);
    $("#apps-list").addEventListener("click", (ev) => {
      const b = ev.target.closest("button");
      if (!b) return;
      if (b.dataset.home === "new") $("#app-new").click();
      if (b.dataset.home === "import") $("#app-import").click();
      if (b.dataset.open) openFile(b.dataset.open);
      if (b.dataset.exportFile) exportFile(b.dataset.exportFile);
      if (b.dataset.delete) deleteFile(b.dataset.delete);
      if (b.dataset.activate) activate({ file: b.dataset.activate }, b.dataset.name);
    });
    $("#apps-list").addEventListener("dblclick", (ev) => {
      const row = ev.target.closest(".app-row");
      if (row && !ev.target.closest("button")) openFile(row.dataset.file);
    });
    $("#apps-list").addEventListener("keydown", (ev) => {
      const row = ev.target.closest(".app-row");
      if (row && ev.key === "Enter" && ev.target === row) openFile(row.dataset.file);
    });

    $("#ed-close").addEventListener("click", close);
    $("#ed-save").addEventListener("click", () => save(false));
    $("#ed-saveas").addEventListener("click", () => save(true));
    $("#ed-export").addEventListener("click", () => download(st.app, st.file));
    $("#ed-clear").addEventListener("click", clearApp);
    $("#ed-finalize").addEventListener("click", finalize);
    $("#ed-run").addEventListener("click", runFromEditor);
    $("#ed-name").addEventListener("input", (ev) => { st.app.name = ev.target.value.trim(); st.app.finalized = false; touch(); });

    // palette: drag and drop, or click / Enter to add after the selected block
    const pal = $("#palette");
    pal.addEventListener("dragstart", (ev) => {
      const it = ev.target.closest(".pal-item");
      if (!it) return;
      ev.dataTransfer.setData("application/x-atlas-block", it.dataset.pal);
      ev.dataTransfer.effectAllowed = "copy";
    });
    pal.addEventListener("click", (ev) => { const it = ev.target.closest(".pal-item"); if (it) addAtCentre(JSON.parse(it.dataset.pal)); });
    pal.addEventListener("keydown", (ev) => { const it = ev.target.closest(".pal-item"); if (it && ev.key === "Enter") addAtCentre(JSON.parse(it.dataset.pal)); });
    const canvas = $("#canvas");
    canvas.addEventListener("dragover", (ev) => { if (ev.dataTransfer.types.includes("application/x-atlas-block")) { ev.preventDefault(); ev.dataTransfer.dropEffect = "copy"; } });
    canvas.addEventListener("drop", (ev) => {
      const raw = ev.dataTransfer.getData("application/x-atlas-block");
      if (!raw) return;
      ev.preventDefault();
      const [x, y] = toWorld(ev.clientX, ev.clientY);
      addFromPalette(JSON.parse(raw), snap(x - NODE_W / 2), snap(y - 20));
    });

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", () => { st.drag = null; renderEdges(); });
    canvas.addEventListener("wheel", (ev) => { ev.preventDefault(); zoomAt(st.view.k * (ev.deltaY < 0 ? 1.1 : 1 / 1.1), ev.clientX, ev.clientY); }, { passive: false });
    const centre = () => { const r = canvas.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
    $("#zoom-in").addEventListener("click", () => zoomAt(st.view.k * 1.2, ...centre()));
    $("#zoom-out").addEventListener("click", () => zoomAt(st.view.k / 1.2, ...centre()));
    $("#zoom-fit").addEventListener("click", fit);

    // inspector fields
    const insp = $("#inspector");
    insp.addEventListener("input", (ev) => {
      const n = st.sel && st.sel.kind === "node" ? nodeById(st.sel.id) : null;
      const t = ev.target;
      if (t.dataset.arg !== undefined && n) { (n.args ||= [])[+t.dataset.arg] = t.value.trim() === "" ? "" : Number(t.value); }
      else if (t.dataset.expr !== undefined && n) n.expr = t.value;
      else if (t.dataset.seconds !== undefined && n) n.seconds = t.value === "" ? "" : Number(t.value);
      else if (t.dataset.desc !== undefined) st.app.description = t.value;
      else return;
      st.app.finalized = false;
      touch();
    });
    insp.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-del-node]") || ev.target.closest("[data-del-edge]")) deleteSelection();
      const go = ev.target.closest("[data-goto-node]");
      if (go) select({ kind: "node", id: go.dataset.gotoNode });
    });

    document.addEventListener("keydown", (ev) => {
      if (!st.app || $("#editor").hidden || $("#dlg").open) return;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") { ev.preventDefault(); save(false); return; }
      if (typing) return;
      if (ev.key === "Delete" || ev.key === "Backspace") { ev.preventDefault(); deleteSelection(); }
      if (ev.key === "Escape") select(null);
    });
    window.addEventListener("beforeunload", (ev) => { if (st.app && st.dirty) { ev.preventDefault(); ev.returnValue = ""; } });
  }

  bind();
  refreshList();

  return {
    // new discovery data: redraw only if the services or relationships changed
    onData() {
      if (st.app && st.drag === null && renderPalette(false)) { renderCanvas(); renderChecks(); }
      if (st.app) updateLive();
      const sig = JSON.stringify(runs().map((r) => [r.name, r.status]));
      if (sig !== st.runsSig) { st.runsSig = sig; if (!$("#apps-home").hidden) renderHome(); }
    },
    refreshList,
    open: openFile,
  };
})();
