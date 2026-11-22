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

   Panzoom moves and zooms the canvas, interact.js drags the blocks and the links (a block is a
   drop zone for a link), Motion animates. Uses $, $$, esc, icon, glyph, getJSON, post, ui,
   animate from app.js. */

const Editor = (() => {
  const GRID = 8, NODE_W = 240;
  const FORMAT = "atlas-iot-app";
  const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

  const st = {
    app: null,         // the app being edited
    file: null,        // its file in the working directory (null: never saved there)
    folder: null,      // where it was last saved
    dirty: false,
    sel: null,         // { kind: "node" | "edge", id }
    sizes: {},         // measured size of every node
    link: null,        // the link being drawn: { from, port, to: [x, y] }
    list: { workdir: "", apps: [] },
    lastData: "",
  };
  let pz = null;       // Panzoom instance of the canvas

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

  const portsOf = (n) => (n.type === "condition" ? ["true", "false"] : ["next"]);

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
      select(null);
      return toast(`Fix ${errs.length} problem${errs.length > 1 ? "s" : ""} before running the app: see the list on the right`, "err");
    }
    activate({ app: st.app, file: st.file }, st.app.name);
  }

  // while the app runs: the block being run gets a dashed ring, a block's result shows on its
  // output for a second after it ran (the server says how long ago each block ran)
  function updateLive() {
    if (!st.app) return;
    const r = activeRun(st.app.name);
    $$("#nodes .node").forEach((el) => {
      const id = el.dataset.id;
      const age = r && r.ages ? r.ages[id] : undefined;
      el.classList.toggle("running", Boolean(r && (r.node === id || age < 1)));
      const v = el.querySelector(".n-val");
      const val = r && r.values ? r.values[id] : undefined;
      const show = Boolean(r) && val !== undefined && (r.node === id || age === undefined || age < 1);
      const text = show ? String(val) : "";
      if (v.textContent !== text || v.hidden === show) {
        const pop = show && v.textContent !== text;
        v.textContent = text;
        v.hidden = !show;
        v.dataset.at = ["true", "false"].includes(String(val)) ? String(val) : "next";
        if (pop) animate(v, { scale: [1.35, 1] }, { type: "spring", bounce: 0.5, duration: 0.4 });
      }
    });
    const btn = $("#ed-run"), on = Boolean(r);
    if (btn.dataset.state !== String(on)) {
      btn.dataset.state = String(on);
      btn.innerHTML = on ? `${icon("stop")}Stop` : `${icon("play")}Activate`;
      btn.classList.toggle("danger", on);
      btn.classList.toggle("ok", !on);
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
      box.innerHTML = `<div class="empty">${icon("triangle-alert")}<h3>The apps cannot be listed</h3><p>${esc(st.list.error)}</p></div>`;
      return;
    }
    if (!st.list.apps.length) {
      box.innerHTML = `<div class="empty">${icon("workflow")}<h3>No apps in this folder yet</h3>
        <p>Start a new app, or open an .iot file saved before. Apps you save here are listed on this page.</p></div>`;
      return;
    }
    box.innerHTML = `<article class="flush"><table class="data apps-table">
      <thead><tr><th>App</th><th>File</th><th>Blocks</th><th>State</th><th>Saved</th><th><span class="sr">Actions</span></th></tr></thead>
      <tbody>${st.list.apps.map((a) => {
        const run = activeRun(a.name);
        return `<tr class="app-row enter" tabindex="0" data-file="${esc(a.file)}" title="Double-click to open">
        <td class="name"><div class="app-id"><span class="app-ico${a.error ? " bad" : run ? " on" : ""}">${icon("workflow")}</span>
          <div><b>${esc(a.name)}</b><small class="muted">${esc(a.error || a.description || "")}</small></div></div></td>
        <td><code>${esc(a.file)}</code></td>
        <td>${a.error ? "" : a.nodes}</td>
        <td>${a.error ? '<span class="state bad">Unreadable</span>' : run ? '<span class="state ok">Active</span>' : a.finalized ? '<span class="state">Finalized</span>' : '<span class="muted">Draft</span>'}</td>
        <td class="muted nowrap">${new Date(a.modified * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</td>
        <td class="row-actions">
          ${a.error ? "" : run
            ? `<button class="sm danger" data-stop-run="${esc(run.id)}">${icon("stop")}Stop</button>`
            : `<button class="ok sm" data-activate="${esc(a.file)}" data-name="${esc(a.name)}">${icon("play")}Activate</button>`}
          <span class="acts">
            ${a.error ? "" : `<button class="secondary sm" data-open="${esc(a.file)}" data-tooltip="Open in the editor" aria-label="Open ${esc(a.file)}">${icon("pencil")}</button>
            <button class="secondary sm" data-export-file="${esc(a.file)}" data-tooltip="Download the .iot file" aria-label="Export ${esc(a.file)}">${icon("download")}</button>`}
            <button class="sm danger" data-delete="${esc(a.file)}" data-tooltip="Delete the file" aria-label="Delete ${esc(a.file)}">${icon("trash")}</button>
          </span>
        </td></tr>`;
      }).join("")}</tbody></table></article>`;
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
    requestAnimationFrame(() => fit(false));
    animate("#editor", { opacity: [0, 1] }, { duration: 0.25 });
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
      select(null);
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
    if (NAME_RE.test(st.app.name)) name.removeAttribute("aria-invalid"); else name.setAttribute("aria-invalid", "true");
    const where = st.file ? (st.folder && st.folder !== st.list.workdir ? `${st.folder}/${st.file}` : st.file) : "not saved yet";
    $("#ed-file").innerHTML = `<code>${esc(where)}</code>${st.dirty ? ' <span class="state warn">unsaved</span>' : ""}${st.app.finalized ? ' <span class="state ok">finalized</span>' : ""}`;
  }

  function renderPalette(force) {
    const d = ui.data;
    const sig = JSON.stringify(d ? [d.services.map((s) => [s.thing, s.name, s.type]), d.relationships.map((r) => [r.name, r.kind])] : []);
    if (!force && sig === st.lastData) return false;
    st.lastData = sig;
    const svcs = services().slice().sort((a, b) => a.name.localeCompare(b.name));
    const types = [...new Set(svcs.map((s) => s.type))].sort((a, b) => typeRank(a) - typeRank(b) || a.localeCompare(b));
    const rels = (d && d.relationships) || [];
    const item = (data, html, title, cls) => `<div class="pal-item ${cls}" draggable="true" tabindex="0" data-pal='${esc(JSON.stringify(data))}' title="${esc(title)}">${html}</div>`;
    $("#palette").innerHTML = `
      <h3>Blocks</h3>
      ${item({ type: "condition" }, `${icon("split")}Condition`, "Tests service results with <, >, ==, AND, OR, NOT", "b-condition")}
      ${item({ type: "wait" }, `${icon("timer")}Wait`, "Pauses the app for some seconds", "b-wait")}
      ${types.map((ty) => `<h3>${esc(ty)} services</h3>${svcs.filter((s) => s.type === ty).map((s) =>
        item({ type: "service", thing: s.thing, service: s.name }, `${glyph(s.type)}<code>${esc(s.name)}</code>`, s.description, `t-${s.type.toLowerCase()}`)).join("")}`).join("")}
      ${rels.length ? `<h3>Relationships</h3>${rels.map((r) =>
        item({ type: "relationship", thing: r.thing, name: r.name, kind: r.kind, first: r.first, second: r.second },
          `<span><code>${esc(r.name)}</code><small>${esc(r.first)} ${r.kind === "order" ? "then" : "if, then"} ${esc(r.second)}</small></span>`,
          r.description, `p-rel ${r.kind}`)).join("")}` : ""}
      ${!svcs.length ? '<p class="muted">No services discovered yet</p>' : ""}`;
    return true;
  }

  /* ------------------------------------------------------------ rendering: canvas */

  function nodeHTML(n, errIds) {
    let head = "", body = "", tint = "";
    if (n.type === "start") {
      head = `${icon("play")}Start`;
    } else if (n.type === "service") {
      const s = findService(n.thing, n.service).svc;
      tint = s ? ` t-${s.type.toLowerCase()}` : "";
      head = `${s ? glyph(s.type) : ""}<code>${esc(n.service)}</code><span class="n-ent">${esc(s ? s.entity_name : "not in the space")}</span>`;
      const ins = s ? s.inputs : [];
      body = `${s && s.output !== "void" ? `<small class="muted">returns ${esc(s.output)}</small>` : ""}
        ${ins.map((inp, k) => `<span class="n-arg">${esc(inp.name)} = <b>${esc((n.args || [])[k] ?? "?")}</b></span>`).join("")}`;
    } else if (n.type === "condition") {
      head = `${icon("split")}Condition`;
      body = `<code class="n-expr">${esc(n.expr || "write a condition")}</code>`;
    } else if (n.type === "wait") {
      head = `${icon("timer")}Wait`;
      body = `<span class="n-arg"><b>${esc(n.seconds ?? "?")}</b> s</span>`;
    }
    const sel = st.sel && st.sel.kind === "node" && st.sel.id === n.id ? " sel" : "";
    const ports = portsOf(n).map((p) => `<span class="port out p-${p}" data-port="${p}" title="Drag to link: ${p === "next" ? "then" : `if ${p}`}"></span>`).join("");
    return `<div class="node panzoom-exclude n-${n.type}${tint}${sel}${errIds.has(n.id) ? " err" : ""}" data-id="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px">
      ${n.type !== "start" ? '<span class="port in"></span>' : ""}
      <div class="n-head">${head}</div>${body.trim() ? `<div class="n-body">${body}</div>` : ""}<span class="n-val" hidden></span>${ports}</div>`;
  }

  function renderCanvas() {
    if (!st.app) return;
    const { errs } = validate();
    const errIds = new Set(errs.map((e) => e.node).filter(Boolean));
    $("#nodes").innerHTML = st.app.nodes.map((n) => nodeHTML(n, errIds)).join("");
    st.sizes = {};
    $$("#nodes .node").forEach((el) => { st.sizes[el.dataset.id] = { w: el.offsetWidth, h: el.offsetHeight }; });
    renderEdges();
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
    const out = [`<defs>${["next", "true", "false"].map((p) => `<marker id="ed-arrow-${p}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto">
      <path d="M1 1L8.5 5L1 9" class="arrow a-${p}"/></marker>`).join("")}</defs>`];
    for (const e of st.app.edges) {
      const a = nodeById(e.from), b = nodeById(e.to);
      if (!a || !b) continue;
      const d = edgePath(a, e.port, b);
      const sel = st.sel && st.sel.kind === "edge" && st.sel.id === `${e.from}:${e.port}` ? " sel" : "";
      out.push(`<g class="edge panzoom-exclude e-${e.port}${sel}" data-edge="${esc(e.from)}:${esc(e.port)}">
        <path class="hit" d="${d}"/><path class="line" d="${d}" marker-end="url(#ed-arrow-${e.port})"/></g>`);
    }
    if (st.link) {
      const a = nodeById(st.link.from), [sx, sy] = portPoint(a, st.link.port), [tx, ty] = st.link.to;
      out.push(`<path class="temp e-${st.link.port}" d="M${sx},${sy} C${sx},${sy + 60} ${tx},${ty - 60} ${tx},${ty}"/>`);
    }
    $("#edges").innerHTML = out.join("");
  }

  /* ------------------------------------------------------------ view (Panzoom) */

  const scale = () => (pz ? pz.getScale() : 1);

  function toWorld(clientX, clientY) {
    const r = $("#canvas").getBoundingClientRect(), k = scale(), p = pz.getPan();
    return [(clientX - r.left) / k - p.x, (clientY - r.top) / k - p.y];
  }

  // the dotted grid of the canvas follows the view
  function onView() {
    const k = scale(), p = pz.getPan(), c = $("#canvas");
    c.style.backgroundSize = `${24 * k}px ${24 * k}px`;
    c.style.backgroundPosition = `${p.x * k}px ${p.y * k}px`;
    $("#zoom-level").textContent = `${Math.round(k * 100)}%`;
  }

  function fit(smooth = true) {
    if (!st.app || !st.app.nodes.length) return;
    const r = $("#canvas").getBoundingClientRect();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of st.app.nodes) {
      const s = st.sizes[n.id] || { w: NODE_W, h: 60 };
      x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + s.w + 60); y1 = Math.max(y1, n.y + s.h + 40);
    }
    const k = Math.min(1.2, Math.max(0.4, Math.min((r.width - 80) / (x1 - x0), (r.height - 80) / (y1 - y0))));
    const px = (r.width - (x1 - x0) * k) / 2 / k - x0, py = Math.max(32, (r.height - (y1 - y0) * k) / 2) / k - y0;
    pz.zoom(k, { animate: smooth, force: true });
    setTimeout(() => pz.pan(px, py, { animate: smooth, force: true }));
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
        html += '<p class="note">The app begins here. Link it to the first block.</p>';
      } else if (n.type === "service") {
        const f = findService(n.thing, n.service);
        if (f.svc) {
          html += `<p class="note">${esc(f.svc.description)}</p><dl class="insp-facts"><dt>Thing</dt><dd><code>${esc(n.thing)}</code></dd>
            <dt>Entity</dt><dd>${esc(f.svc.entity_name)}</dd><dt>Type</dt><dd>${glyph(f.svc.type)} ${esc(f.svc.type)}</dd><dt>Returns</dt><dd><code>${esc(f.svc.output)}</code></dd></dl>`;
          html += f.svc.inputs.map((inp, k) => `<label>${esc(inp.name)} <small class="muted">${esc(inp.type)}</small>
            <input type="number" step="1" data-arg="${k}" value="${esc((n.args || [])[k] ?? "")}"></label>`).join("");
          html += '<p class="note">Its output link is followed only if the call succeeds.</p>';
        } else {
          html += `<p class="note err">${esc(f.error)}. This block came from another space or the thing is off.</p>`;
        }
      } else if (n.type === "condition") {
        html += `<label>Condition<textarea data-expr rows="3" spellcheck="false">${esc(n.expr || "")}</textarea></label>
          <p class="note">Compare the result of services, for example<br><code>Read_Temp() &gt; 28</code><br>
          <code>Read_Sun() &lt; 60 AND NOT Read_Temp() &gt;= 35</code><br>Operators: &lt; &lt;= &gt; &gt;= == != , AND, OR, NOT, ( ).
          The services are called when the block is reached. Link <b class="c-true">true</b> and <b class="c-false">false</b> to the blocks that follow.</p>`;
      } else if (n.type === "wait") {
        html += `<label>Seconds<input type="number" min="0" step="0.5" data-seconds value="${esc(n.seconds ?? "")}"></label>`;
      }
      if (n.type !== "start") html += `<button class="sm danger" data-del-node>${icon("trash")}Delete block</button>`;
    } else if (e) {
      const a = nodeById(e.from), b = nodeById(e.to);
      html += `<h3>Link</h3><p class="note">${esc(label(a))} ${e.port === "next" ? "then" : `if <b class="c-${e.port}">${e.port}</b>`} ${esc(label(b))}</p>
        <button class="sm danger" data-del-edge>${icon("trash")}Delete link</button>`;
    } else {
      html += `<h3>App</h3>
        <label>Description<textarea data-desc rows="3">${esc(st.app.description || "")}</textarea></label>
        <p class="note">Select a block or a link to edit it. Delete removes the selection, the mouse wheel zooms, dragging the background moves the view.</p>`;
    }
    html += '<div id="checks"></div>';
    box.innerHTML = html;
    renderChecks();
    animate(box.children, { opacity: [0, 1], x: [6, 0] }, { duration: 0.2, delay: stagger(0.02) });
  }

  function renderChecks() {
    const box = $("#checks");
    if (!box || !st.app) return;
    const { errs, warns } = validate();
    const item = (x, cls, ic) => `<li class="${cls}"${x.node ? ` data-goto-node="${esc(x.node)}"` : ""}>${icon(ic)}<span>${esc(x.msg)}</span></li>`;
    box.innerHTML = `<h4>Check</h4>${!errs.length && !warns.length ? `<p class="ready">${icon("check")}Ready to finalize</p>`
      : `<ul class="checks">${errs.map((x) => item(x, "c-err", "circle-x")).join("")}${warns.map((x) => item(x, "c-warn", "triangle-alert")).join("")}</ul>`}`;
  }

  // selecting only changes classes: the blocks are not redrawn, so a drag can start on them
  function select(sel) {
    st.sel = sel;
    $$("#nodes .node").forEach((el) => el.classList.toggle("sel", Boolean(sel && sel.kind === "node" && sel.id === el.dataset.id)));
    $$("#edges .edge").forEach((el) => el.classList.toggle("sel", Boolean(sel && sel.kind === "edge" && sel.id === el.dataset.edge)));
    renderInspector();
  }

  /* ------------------------------------------------------------ adding blocks */

  function addFromPalette(data, x, y, linkAfterSelected = false) {
    const a = st.app;
    let first = null;
    const added = [];
    const svcNode = (service, nx, ny) => {
      const s = findService(data.thing, service).svc;
      return { id: uid(), type: "service", thing: data.thing, service, args: s ? s.inputs.map(() => "") : [], x: nx, y: ny };
    };
    if (data.type === "service") {
      first = svcNode(data.service, x, y);
      added.push(first);
    } else if (data.type === "condition") {
      first = { id: uid(), type: "condition", expr: "", x, y };
      added.push(first);
    } else if (data.type === "wait") {
      first = { id: uid(), type: "wait", seconds: 1, x, y };
      added.push(first);
    } else if (data.type === "relationship") {
      const b = svcNode(data.second, x, y + 160);
      if (data.kind === "order") {
        first = svcNode(data.first, x, y);
        added.push(first, b);
        a.nodes.push(...added);
        setEdge(first.id, "next", b.id);
      } else {
        first = { id: uid(), type: "condition", expr: `${data.first}() > N`, x, y };
        b.x = x - 40;
        added.push(first, b);
        a.nodes.push(...added);
        setEdge(first.id, "true", b.id);
      }
    }
    if (!first) return;
    if (data.type !== "relationship") a.nodes.push(...added);
    // a block added with a click (not dragged to a place) goes after the selected one, if its output is free
    const prev = linkAfterSelected && st.sel && st.sel.kind === "node" ? nodeById(st.sel.id) : null;
    if (prev && portsOf(prev).length === 1 && !a.edges.some((e) => e.from === prev.id) && data.type !== "relationship" && prev.id !== first.id) {
      setEdge(prev.id, "next", first.id);
    }
    st.sel = { kind: "node", id: first.id };
    touch();
    renderInspector();
    const els = added.map((n) => $(`#nodes .node[data-id="${CSS.escape(n.id)}"]`)).filter(Boolean);
    animate(els, { opacity: [0, 1], scale: [0.92, 1] }, { type: "spring", bounce: 0.35, duration: 0.4 });
  }

  function addAtCentre(data) {
    const r = $("#canvas").getBoundingClientRect();
    const sel = st.sel && st.sel.kind === "node" ? nodeById(st.sel.id) : null;
    const [x, y] = sel ? [sel.x, sel.y + (st.sizes[sel.id] || { h: 60 }).h + 72] : toWorld(r.left + r.width / 2 - NODE_W / 2, r.top + r.height / 3);
    addFromPalette(data, snap(x), snap(y), true);
  }

  async function deleteSelection() {
    if (!st.sel) return;
    if (st.sel.kind === "node") {
      const n = nodeById(st.sel.id);
      if (!n) return;
      if (n.type === "start") { toast("Start cannot be deleted: every app has one", "err"); return; }
      const el = $(`#nodes .node[data-id="${CSS.escape(n.id)}"]`);
      if (el) await animate(el, { opacity: 0, scale: 0.9 }, { duration: 0.15 });
      st.app.nodes = st.app.nodes.filter((x) => x.id !== n.id);
      st.app.edges = st.app.edges.filter((e) => e.from !== n.id && e.to !== n.id);
    } else {
      st.app.edges = st.app.edges.filter((e) => `${e.from}:${e.port}` !== st.sel.id);
    }
    st.sel = null;
    renderInspector();
    touch();
  }

  /* ------------------------------------------------------------ gestures (interact.js) */

  function bindGestures() {
    const canvas = $("#canvas");
    pz = Panzoom($("#world"), { canvas: true, origin: "0 0", minScale: 0.4, maxScale: 2, step: 0.15, cursor: "default" });
    $("#world").addEventListener("panzoomchange", onView);
    canvas.addEventListener("wheel", (ev) => { if (!st.link) pz.zoomWithWheel(ev); }, { passive: false });
    onView();

    // a click on the background (no pan) clears the selection; a click on a block or link selects it
    let down = null;
    canvas.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || ev.target.closest(".port")) return;
      const node = ev.target.closest(".node"), edge = ev.target.closest(".edge");
      if (node) { if (!st.sel || st.sel.id !== node.dataset.id) select({ kind: "node", id: node.dataset.id }); }
      else if (edge) select({ kind: "edge", id: edge.dataset.edge });
      else down = [ev.clientX, ev.clientY];
      canvas.focus({ preventScroll: true });
    });
    canvas.addEventListener("pointerup", (ev) => {
      if (down && Math.abs(ev.clientX - down[0]) + Math.abs(ev.clientY - down[1]) < 4 && st.sel) select(null);
      down = null;
    });

    // moving a block: it follows the pointer, then settles on the grid
    interact("#nodes .node").draggable({
      ignoreFrom: ".port",
      listeners: {
        move(ev) {
          const n = nodeById(ev.target.dataset.id), k = scale();
          n.x += ev.dx / k; n.y += ev.dy / k; st.moved = true;
          ev.target.style.left = `${n.x}px`; ev.target.style.top = `${n.y}px`;
          renderEdges();
        },
        end(ev) {
          const n = nodeById(ev.target.dataset.id);
          const from = [n.x, n.y];
          n.x = snap(n.x); n.y = snap(n.y);
          animate(ev.target, { left: [`${from[0]}px`, `${n.x}px`], top: [`${from[1]}px`, `${n.y}px`] }, { duration: 0.15 })
            .then(() => { st.moved = false; touch(); });
        },
      },
    });

    // drawing a link: from an output dot to a block, which lights up as a drop zone
    interact("#nodes .port.out").draggable({
      listeners: {
        start(ev) {
          const node = ev.target.closest(".node");
          st.link = { from: node.dataset.id, port: ev.target.dataset.port, to: toWorld(ev.clientX, ev.clientY) };
          canvas.classList.add("linking");
        },
        move(ev) { st.link.to = toWorld(ev.clientX, ev.clientY); renderEdges(); },
        end() { st.link = null; canvas.classList.remove("linking"); renderEdges(); },
      },
    });
    interact("#nodes .node").dropzone({
      accept: ".port.out",
      overlap: "pointer",
      checker: (dragEv, ev, dropped, zone, zoneEl, dragable, dragEl) =>
        dropped && !zoneEl.classList.contains("n-start") && zoneEl !== dragEl.closest(".node"),
      listeners: {
        dragenter(ev) { ev.target.classList.add("drop"); },
        dragleave(ev) { ev.target.classList.remove("drop"); },
        drop(ev) {
          ev.target.classList.remove("drop");
          if (!st.link) return;
          setEdge(st.link.from, st.link.port, ev.target.dataset.id);
          st.link = null;
          touch();
        },
      },
    });
  }

  /* ------------------------------------------------------------ dialogs and toasts */

  function ask({ title, text = "", fields = [], ok = "OK", cancel = "Cancel", danger = false }) {
    const dlg = $("#dlg");
    dlg.innerHTML = `<article><form method="dialog">
      <h3>${esc(title)}</h3>${text ? `<p class="muted">${esc(text)}</p>` : ""}
      ${fields.map((f) => `<label>${esc(f.label)}<input name="${esc(f.name)}" value="${esc(f.value || "")}" spellcheck="false" autocomplete="off"></label>`).join("")}
      <footer><button class="secondary" value="cancel" type="submit" formnovalidate>${esc(cancel)}</button>
      <button class="${danger ? "danger-fill" : ""}" value="ok" type="submit">${esc(ok)}</button></footer></form></article>`;
    return new Promise((resolve) => {
      dlg.onclose = () => {
        if (dlg.returnValue !== "ok") return resolve(null);
        const out = {};
        $$("input", dlg).forEach((i) => { out[i.name] = i.value.trim(); });
        resolve(fields.length ? out : true);
      };
      dlg.returnValue = "";
      dlg.showModal();
      animate($("article", dlg), { opacity: [0, 1], y: [10, 0] }, { duration: 0.22 });
      ($("input", dlg) || $('button[value="ok"]', dlg)).focus();
    });
  }

  let toastTimer = null;
  function toast(msg, kind = "ok") {
    const t = $("#toast");
    t.textContent = msg;
    t.className = `toast ${kind}`;
    animate(t, { opacity: [0, 1], y: [12, 0] }, { duration: 0.25 });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => animate(t, { opacity: 0, y: 8 }, { duration: 0.3 }), kind === "ok" ? 2800 : 6000);
  }

  /* ------------------------------------------------------------ events */

  function bind() {
    $("#app-new").addEventListener("click", async () => { if (await leaveEditor()) load(newApp(), null, null); });
    $("#app-import").addEventListener("click", () => $("#app-import-file").click());
    $("#app-import-file").addEventListener("change", (ev) => importFile(ev.target));
    $("#workdir-change").addEventListener("click", (ev) => { ev.preventDefault(); changeWorkdir(); });
    $("#apps-list").addEventListener("click", (ev) => {
      const b = ev.target.closest("button");
      if (!b) return;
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

    bindGestures();
    const centre = () => { const r = canvas.getBoundingClientRect(); return { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }; };
    $("#zoom-in").addEventListener("click", () => pz.zoomToPoint(scale() * 1.2, centre(), { animate: true }));
    $("#zoom-out").addEventListener("click", () => pz.zoomToPoint(scale() / 1.2, centre(), { animate: true }));
    $("#zoom-fit").addEventListener("click", () => fit(true));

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
      if (st.app && !st.link && !st.moved && renderPalette(false)) { renderCanvas(); renderChecks(); }
      if (st.app) updateLive();
      const sig = JSON.stringify(runs().map((r) => [r.name, r.status]));
      if (sig !== st.runsSig) { st.runsSig = sig; if (!$("#apps-home").hidden) renderHome(); }
    },
    refreshList,
    open: openFile,
  };
})();
