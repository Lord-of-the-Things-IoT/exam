"use strict";
/* Atlas IoT App IDE: browser side.
   Polls the IDE server (/api/state, /api/events) and renders the space meta information,
   the startup scan, the Things, Services and Relationships tabs, the app status panel and
   the console. Libraries (vendored, so the IDE works offline): Pico.css for the look,
   Lucide for the icons, Motion for the animations, dagre to place the relationships graph. */

const { animate, stagger } = Motion;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ------------------------------------------------------------ icons (Lucide) */

// icon("save") returns the inline SVG of a Lucide icon; a few names keep the IDE's own words
const ICON_ALIAS = { stop: "square", trash: "trash-2", check: "circle-check", fit: "scan", "save-as": "copy-plus" };
const iconCache = {};
function icon(name, cls = "") {
  name = ICON_ALIAS[name] || name;
  const key = `${name}|${cls}`;
  if (iconCache[key]) return iconCache[key];
  const pascal = name.replace(/(^|-)([a-z0-9])/g, (m, d, c) => c.toUpperCase());
  const node = lucide.icons[pascal] || lucide[pascal];
  if (!node) return "";
  const kids = Array.isArray(node[0]) ? node : node[2];
  const inner = kids.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}/>`).join("");
  return (iconCache[key] = `<svg class="ico ${cls}" viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`);
}

// one mark per service Type as tweeted (Report, Action, Condition)
const GLYPH_ICON = { Report: "circle-dot", Action: "play", Condition: "diamond" };
const glyph = (type) => icon(GLYPH_ICON[type] || "circle", `glyph t-${String(type || "other").toLowerCase()}`);
const TYPE_ORDER = ["Report", "Condition", "Action"];
const typeRank = (t) => (TYPE_ORDER.includes(t) ? TYPE_ORDER.indexOf(t) : TYPE_ORDER.length);

const ui = {
  data: null,
  sig: {},                 // last rendered data per section, to re-render only on changes
  freezeDismissed: false,  // the developer opened the IDE after a scan timeout
  freezeSeen: false,       // the scan card was shown at least once
  eventsSince: 0,
  consoleFilter: "",
  svcFilter: "",
  svcType: "all",
  tryOpen: new Set(),      // services whose "try" panel is open
  tryValues: {},
  tryResults: {},
  addrEditing: null,       // thing whose address is being edited
  addrError: "",
  ring: {},                // ticks drawn per thing, to animate only the new ones
  tally: {},               // counters shown, to count up from the old value
  lastRaw: null,           // last tweet text drawn
  runsSig: null,           // last status panel drawn
};

/* ------------------------------------------------------------ server */

async function getJSON(url, opts) {
  const res = await fetch(url, Object.assign({ cache: "no-store" }, opts));
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || res.statusText), { body });
  return body;
}
const post = (url, body) => getJSON(url, { method: "POST", body: JSON.stringify(body || {}) });

async function refresh() {
  ui.data = await getJSON("/api/state").catch(() => ui.data);
  if (ui.data) render();
}

async function pollState() {
  let delay = 1000;
  try {
    ui.data = await getJSON("/api/state");
    render();
    // faster while an app runs, so the status panel and the editor follow it
    if (ui.data.scan.state === "ready") delay = (ui.data.runs || []).some((r) => r.status === "active") ? 500 : 2500;
  } catch (e) {
    $("#meta").innerHTML = metaItem("IDE server", '<span class="state warn">not reachable</span>');
  }
  setTimeout(pollState, delay);
}

async function pollEvents() {
  try {
    const { events } = await getJSON(`/api/events?since=${ui.eventsSince}`);
    for (const ev of events) { ui.eventsSince = ev.id; addLog(ev); }
  } catch (e) { /* the state poll already shows that the server is unreachable */ }
  setTimeout(pollEvents, 1000);
}

/* ------------------------------------------------------------ space meta information */

const metaItem = (label, html) => `<div><dt>${esc(label)}</dt><dd>${html}</dd></div>`;

function renderMeta(d) {
  const m = d.meta, s = d.scan;
  $("#brand-sub").textContent = d.spaces.length ? `${d.spaces.join(", ")} space` : "IoT apps for Atlas smart spaces";
  const state = s.state === "scanning" ? ["scanning", "Listening"]
    : s.reason === "complete" ? ["ok", "Done"] : ["warn", "Incomplete"];
  const html = [
    metaItem("Smart space", esc(d.spaces.join(", ") || "none yet")),
    metaItem("Scan", `<span class="state ${state[0]}">${state[1]}</span>`),
    metaItem("IDE address", `<code>${esc(`${m.ide_ip}:${m.ide_port}`)}</code>`),
  ].join("");
  if (html !== ui.metaHTML) { ui.metaHTML = html; $("#meta").innerHTML = html; }
}

/* ------------------------------------------------------------ addresses */

function addressHTML(t) {
  if (ui.addrEditing === t.id) {
    return `<form class="addr-edit" data-addr-form="${esc(t.id)}" role="group">
      <input name="ip" value="${esc(t.ip)}" aria-label="Address of ${esc(t.id)}" autocomplete="off" spellcheck="false" ${ui.addrError ? 'aria-invalid="true"' : ""}>
      <button class="sm" type="submit">Save</button>
      ${t.ip_source === "manual" ? '<button class="secondary sm" type="button" data-addr-reset>Detected</button>' : ""}
      <button class="secondary sm" type="button" data-addr-cancel>Cancel</button>
    </form>${ui.addrError ? `<small class="err">${esc(ui.addrError)}</small>` : ""}`;
  }
  return `<code>${esc(t.ip)}:${esc(t.port)}</code>${t.ip_source === "manual" ? ' <small class="muted">set by hand</small>' : ""}
    <a href="#" data-addr-edit="${esc(t.id)}">Change</a>`;
}

async function saveAddress(thing, ip) {
  try {
    await post("/api/address", { thing, ip });
    ui.addrEditing = null; ui.addrError = "";
  } catch (e) {
    ui.addrError = e.message;
  }
  ui.sig = {};
  await refresh();
}

/* ------------------------------------------------------------ startup scan */

// Tweet Types: the counters show only the types received; the known ones get an order and a
// colour (CSS classes), any other type a fallback colour, without code changes
const KNOWN_KINDS = ["Identity_Thing", "Identity_Language", "Identity_Entity", "Service", "Relationship"];
const FALLBACK_COLOURS = ["#5fb3b3", "#d9895b", "#a48be0", "#8fb85f", "#d47592"];
function kindsHeard(things) {
  const seen = new Set(things.flatMap((t) => t.cycle));
  const extra = [...seen].filter((k) => !KNOWN_KINDS.includes(k)).sort();
  return [...KNOWN_KINDS.filter((k) => seen.has(k)), ...extra];
}
function kindColour(kind) {   // null for known kinds, styled by CSS
  if (KNOWN_KINDS.includes(kind)) return null;
  let h = 0;
  for (const c of kind) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return FALLBACK_COLOURS[h % FALLBACK_COLOURS.length];
}
const kindClass = (kind) => (KNOWN_KINDS.includes(kind) ? kind : "other-kind");
const kindKey = (kind) => { const c = kindColour(kind); return `<i class="key ${kindClass(kind)}"${c ? ` style="background:${c}"` : ""}></i>`; };

// one ring per thing (up to three): a tick per tweet of its cycle, lit once confirmed
function renderRing(things) {
  const C = 100, radii = [84, 66, 48], shown = things.slice(0, 3);
  let out = "";
  if (!shown.length) out += `<circle class="track" cx="${C}" cy="${C}" r="${radii[0]}"/>`;
  const fresh = [], lit = [];
  shown.forEach((t, k) => {
    const r = radii[k], n = t.cycle.length, prev = ui.ring[t.id] || { n: 0, lit: 0 };
    out += `<circle class="${t.complete ? "closed" : "track"}" cx="${C}" cy="${C}" r="${r}"/>`;
    const step = t.complete ? 360 / n : Math.min(12, 340 / Math.max(n, 1));
    const litN = t.complete ? n : t.confirmed;
    t.cycle.forEach((kind, i) => {
      const a = (i * step - 90) * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a);
      const col = kindColour(kind);
      const id = `${k}-${i}`;
      if (i >= prev.n) fresh.push(id); else if (i < litN && i >= prev.lit) lit.push(id);
      out += `<line data-t="${id}" class="tick ${kindClass(kind)}${i < litN ? " ok" : ""}"${col ? ` style="stroke:${col}"` : ""}
        x1="${(C + (r - 6) * cos).toFixed(1)}" y1="${(C + (r - 6) * sin).toFixed(1)}" x2="${(C + (r + 6) * cos).toFixed(1)}" y2="${(C + (r + 6) * sin).toFixed(1)}"/>`;
    });
    ui.ring[t.id] = { n, lit: litN };
  });
  const heard = things.reduce((a, t) => a + t.cycle.length, 0);
  out += `<text class="count" x="${C}" y="${C + 6}" text-anchor="middle">${heard}</text>
          <text class="small" x="${C}" y="${C + 22}" text-anchor="middle">TWEETS</text>`;
  const svg = $("#ring");
  svg.innerHTML = out;
  // new ticks pop in one after another, confirmed ones light up
  const pick = (ids) => ids.map((id) => svg.querySelector(`[data-t="${id}"]`));
  if (fresh.length) animate(pick(fresh), { opacity: [0, 1], strokeWidth: [9, 4] }, { duration: 0.45, delay: stagger(0.06) });
  if (lit.length) animate(pick(lit), { opacity: [0.35, 1] }, { duration: 0.5, delay: stagger(0.05) });
  if (fresh.length) animate(svg.querySelector(".count"), { scale: [1.18, 1] }, { duration: 0.35 });
}

// counters count up from what they showed before
function renderTally(d) {
  const heard = (kind) => d.things.reduce((a, t) => a + t.cycle.filter((k) => k === kind).length, 0);
  const kinds = kindsHeard(d.things);
  const box = $("#tally");
  if (box.dataset.kinds !== kinds.join()) {
    box.dataset.kinds = kinds.join();
    box.innerHTML = kinds.map((k) => `<div data-kind="${esc(k)}"><dt>${kindKey(k)}<code>${esc(k)}</code></dt><dd>${ui.tally[k] || 0}</dd></div>`).join("");
  }
  for (const k of kinds) {
    const n = heard(k), was = ui.tally[k] || 0, dd = $(`[data-kind="${CSS.escape(k)}"] dd`, box);
    if (n === was) continue;
    ui.tally[k] = n;
    animate(was, n, { duration: 0.6, ease: "easeOut", onUpdate: (v) => { dd.textContent = Math.round(v); } });
    animate(dd, { color: ["var(--pico-primary)", "var(--pico-color)"] }, { duration: 0.8 });
  }
}

let sweepAnim = null;
function radar(on) {
  if (on && !sweepAnim) sweepAnim = animate("#sweep", { rotate: [0, 360] }, { duration: 3.2, repeat: Infinity, ease: "linear" });
  if (!on && sweepAnim) { sweepAnim.stop(); sweepAnim = null; animate("#sweep", { opacity: 0 }, { duration: 0.4 }); }
  if (on) $("#sweep").style.opacity = "";
}

function renderFreeze(d) {
  const s = d.scan, el = $("#freeze");
  const scanning = s.state === "scanning";
  const timedOut = s.state === "ready" && s.reason !== "complete";
  renderRing(d.things);
  renderTally(d);

  if (ui.addrEditing === null || !$("#scan-things [data-addr-form]")) {
    const html = d.things.length ? d.things.map((t) => `
      <div class="scan-thing${t.complete ? " ok" : ""}">
        <b>${esc(t.name)}</b> <small class="muted">#${esc(t.id)}</small>
        <small>${t.complete ? `${icon("check")} Loop heard twice`
          : t.confirmed ? `Second loop, ${t.confirmed} of ${t.cycle.length}` : `${t.cycle.length} ${t.cycle.length === 1 ? "tweet" : "tweets"} so far`}</small>
        <div class="addr">${addressHTML(t)}</div>
      </div>`).join("") : "";
    if (html !== ui.scanThingsHTML) { ui.scanThingsHTML = html; $("#scan-things").innerHTML = html; }
  }
  renderLastTweet(s.last_tweet);
  $("#timer").value = Math.min(100, (100 * s.elapsed) / s.timeout);
  $("#timer").classList.toggle("done", !scanning);
  $("#scan-elapsed").textContent = scanning ? `${Math.round(s.elapsed)} s of ${Math.round(s.timeout)}` : `Done in ${Math.round(s.ready_at - s.started)} s`;
  $("#freeze-space").textContent = d.spaces.length ? `${scanning ? "Scanning" : "Smart space"} ${d.spaces.join(", ")}` : "Atlas smart space";

  const show = () => { if (!el.open) { el.showModal(); ui.freezeSeen = true; animate("#freeze article", { opacity: [0, 1], scale: [0.97, 1] }, { duration: 0.3 }); } };
  if (scanning) {
    show();
    el.classList.remove("done");
    radar(true);
    $("#freeze-title").textContent = "Listening";
    const second = d.things.length > 0 && d.things.every((t) => t.heard_once);
    $("#freeze-sub").textContent = !d.things.length ? "Waiting for the first tweet."
      : second ? "Second loop: checking that nothing is missing." : "First loop: collecting every tweet.";
    $("#freeze-actions").hidden = true;
    $("#freeze-cancel").hidden = !s.cancellable;   // only a rescan from the running IDE can be cancelled
  } else if (timedOut && !ui.freezeDismissed) {
    show();
    radar(false);
    el.classList.add("done");
    $("#freeze-cancel").hidden = true;
    $("#freeze-title").textContent = s.reason === "timeout-empty" ? "No thing answered" : "Scan incomplete";
    $("#freeze-sub").textContent = s.reason === "timeout-empty"
      ? "No tweet arrived. Start Atlas on the things, check that this computer is on the same network, then scan again."
      : "Some things did not finish their loop in time. Open the IDE with what it knows, or scan again.";
    $("#freeze-actions").hidden = false;
  } else if (el.open && !el.classList.contains("done")) {
    radar(false);
    el.classList.add("done");
    $("#freeze-cancel").hidden = true;
    $("#freeze-title").textContent = "Ready";
    $("#freeze-sub").textContent = [`${d.things.length} ${d.things.length === 1 ? "thing" : "things"}`, `${d.services.length} services`, `${d.relationships.length} relationships`].join(" · ");
    if (!ui.addrEditing) setTimeout(() => { if (ui.data.scan.state === "ready") closeFreeze(); }, 1100);
  }
}

async function closeFreeze() {
  const el = $("#freeze");
  if (!el.open) return;
  await animate("#freeze article", { opacity: 0, scale: 0.97 }, { duration: 0.25 });
  el.close();
}

// the tweet just received, with keys and values coloured
function renderLastTweet(lt) {
  if (!lt) return;
  const meta = `${kindKey(lt.kind)}<code>${esc(lt.kind)}</code> from ${esc(lt.ip)}`;
  if (meta !== ui.ltMeta) { ui.ltMeta = meta; $("#last-tweet-meta").innerHTML = meta; }
  if (lt.raw === ui.lastRaw) return;
  ui.lastRaw = lt.raw;
  let text;
  try {
    text = JSON.stringify(JSON.parse(lt.raw), null, 2);
  } catch (e) {
    text = lt.raw.trim().replace(/^\{\s*/, "{\n  ").replace(/\s*\}$/, "\n}").replace(/",\s*"/g, '",\n  "');
  }
  const pre = $("#last-tweet-body");
  pre.innerHTML = esc(text).replace(/^(\s*)(&quot;[^&]*?&quot;)(:\s?)(.*)$/gm, '$1<span class="k">$2</span>$3<span class="v">$4</span>');
  animate(pre, { opacity: [0.3, 1], y: [4, 0] }, { duration: 0.3 });
}

/* ------------------------------------------------------------ status panel (running apps) */

const RUN_LABEL = { active: "Active", stopped: "Stopped (inactive)", completed: "Completed", failed: "Failed" };

function renderRuns(runs) {
  const sig = JSON.stringify(runs.map((r) => [r.id, r.status, r.detail, r.steps]));
  if (sig === ui.runsSig) return;
  ui.runsSig = sig;
  $("#runs-clear").hidden = !runs.some((r) => r.status !== "active");
  const box = $("#status-body");
  if (!runs.length) { box.innerHTML = '<p class="empty-line">Nothing has run yet</p>'; return; }
  const time = (t) => new Date(t * 1000).toLocaleTimeString([], { hour12: false });
  box.innerHTML = `<table class="runs"><tbody>${runs.map((r) => `<tr class="run-${r.status}">
    <td><b>${esc(r.name)}</b><small title="${esc(r.detail)}">${esc(r.detail || "starting")}</small></td>
    <td class="muted">${time(r.started)}</td>
    <td><span class="state ${r.status === "active" ? "ok" : r.status === "failed" ? "bad" : ""}">${RUN_LABEL[r.status] || esc(r.status)}</span></td>
    <td class="act">${r.status === "active" ? `<button class="secondary sm" data-stop-run="${esc(r.id)}" aria-label="Stop ${esc(r.name)}">${icon("stop")}</button>` : ""}</td>
  </tr>`).join("")}</tbody></table>`;
}

async function stopRun(id) {
  try { await post("/api/runs/stop", { id }); } catch (e) { /* the panel shows the real state */ }
  await refresh();
}

/* ------------------------------------------------------------ tabs */

function render() {
  const d = ui.data;
  renderMeta(d);
  const s = d.scan;
  if (s.state === "scanning" || $("#freeze").open || (s.state === "ready" && s.reason !== "complete" && !ui.freezeDismissed)) renderFreeze(d);
  $("#n-things").textContent = d.things.length;
  $("#n-services").textContent = d.services.length;
  $("#n-relationships").textContent = d.relationships.length;
  const skip = new Set(["last_tweet_s", "last_seen", "tweets", "cycle", "packet_ip"]);
  const sig = (x) => JSON.stringify(x, (k, v) => (skip.has(k) ? undefined : v));
  const parts = {
    things: sig([d.things, d.services, ui.addrEditing, ui.addrError]),
    services: sig(d.services),
    relationships: sig([d.relationships, d.services]),
  };
  if (parts.things !== ui.sig.things) { ui.sig.things = parts.things; renderThings(d); }
  if (parts.services !== ui.sig.services) { ui.sig.services = parts.services; renderServices(); }
  if (parts.relationships !== ui.sig.relationships) { ui.sig.relationships = parts.relationships; renderRelationships(d); }
  renderRuns(d.runs || []);
  if (typeof Editor !== "undefined") Editor.onData();
  for (const t of d.things) {
    const el = $(`[data-last="${CSS.escape(t.id)}"]`);
    if (el) el.textContent = `last tweet ${Math.round(t.last_tweet_s)} s ago`;
  }
}

// the underline slides to the selected tab
function moveInk(instant) {
  const b = $('.tabs [aria-selected="true"]'), ink = $(".tab-ink");
  if (!b) return;
  const to = { x: b.offsetLeft, width: b.offsetWidth };
  ink.style.background = getComputedStyle(b).getPropertyValue("--zone");
  if (instant) { ink.style.transform = `translateX(${to.x}px)`; ink.style.width = `${to.width}px`; }
  else animate(ink, to, { type: "spring", bounce: 0.2, duration: 0.45 });
}

function switchTab(name, instant = false) {
  if (!$(`#tab-${name}`)) name = "things";
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
  const was = $(".tab-panel.active");
  $$(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${name}`));
  moveInk(instant);
  const panel = $(`#tab-${name}`);
  if (was !== panel && !instant) {
    animate(panel, { opacity: [0, 1], y: [8, 0] }, { duration: 0.28, ease: "easeOut" });
    const rows = $$(".enter", panel).slice(0, 24);
    if (rows.length) animate(rows, { opacity: [0, 1], y: [6, 0] }, { duration: 0.3, delay: stagger(0.025, { startDelay: 0.05 }) });
  }
}

/* ------------------------------------------------------------ things */

function renderThings(d) {
  if (!d.things.length) {
    $("#tab-things").innerHTML = `<div class="empty">${icon("radar")}<h3>No things yet</h3>
      <p>A thing appears here as soon as its identity tweet is heard. Start Atlas on the things, then scan again.</p></div>`;
    return;
  }
  const typeOf = Object.fromEntries(d.services.map((s) => [`${s.thing}/${s.name}`, s.type]));
  $("#tab-things").innerHTML = d.things.map((t) => {
    const facts = [
      ["Address", addressHTML(t)], ["Network", esc(t.network)], ["Protocol", esc(t.protocol)],
      ["Owner", esc(t.owner)], ["OS", esc(t.os)], ["Vendor", esc(t.vendor)], ["Model", esc(t.model)],
    ].filter(([, v]) => v);
    return `<article class="thing">
      <header>
        <div>
          <h2>${esc(t.name)} <code class="muted">#${esc(t.id)}</code></h2>
          <p>${esc(t.description) || "This thing tweets no description."}</p>
          <small class="thing-status"><span class="state ${t.complete ? "ok" : "warn"}">${t.complete ? "Loop confirmed" : "Loop not confirmed"}</span>
            <span class="muted" data-last="${esc(t.id)}">last tweet ${Math.round(t.last_tweet_s)} s ago</span></small>
        </div>
        <dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>
      </header>
      <h3>Entities <small class="muted">${t.entities.length} entities · ${t.n_services} services · ${t.n_relationships} relationships</small></h3>
      <div class="overflow-auto"><table class="data">
        <thead><tr><th>Entity</th><th>Description</th><th>Services</th></tr></thead>
        <tbody>${t.entities.map((e) => `<tr class="enter">
          <td class="name"><span class="dot ${e.type.toLowerCase() === "connected" ? "on" : ""}" title="${esc(e.type) || "unknown"}"></span>${esc(e.name)} <code class="muted">#${esc(e.id)}</code></td>
          <td class="desc">${esc(e.description)}</td>
          <td><div class="tags">${e.services.map((n) => {
            const ty = typeOf[`${t.id}/${n}`] || "";
            return `<button class="tag" data-goto="${esc(t.id)}/${esc(n)}" title="${esc(ty)} service">${glyph(ty)}${esc(n)}</button>`;
          }).join("") || '<small class="muted">none</small>'}</div></td></tr>`).join("")}</tbody>
      </table></div>
      ${Object.entries(t.other || {}).map(([kind, items]) => {
        const keys = [...new Set(items.flatMap((f) => Object.keys(f)))];
        return `<h3>${esc(kind)} <small class="muted">${items.length} tweet${items.length === 1 ? "" : "s"} of a type with no special view, as received</small></h3>
        <div class="overflow-auto"><table class="data"><thead><tr>${keys.map((k) => `<th>${esc(k)}</th>`).join("")}</tr></thead>
        <tbody>${items.map((f) => `<tr>${keys.map((k) => `<td>${esc(f[k] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
      }).join("")}
    </article>`;
  }).join("");
}

/* ------------------------------------------------------------ services */

function signature(s) {
  const params = s.inputs.map((i) => `<span class="param">${esc(i.name)}</span><span class="type">: ${esc(i.type)}</span>`).join(", ");
  return `<span class="name">${esc(s.name)}</span>(${params})<span class="type">: ${esc(s.output)}</span>`;
}

function renderServiceFilters() {
  const all = ui.data.services;
  const types = [...new Set(all.map((s) => s.type))].sort((a, b) => typeRank(a) - typeRank(b) || a.localeCompare(b));
  if (ui.svcType !== "all" && !types.includes(ui.svcType)) ui.svcType = "all";
  $("#svc-types").innerHTML = ["all", ...types].map((t) => {
    const n = t === "all" ? all.length : all.filter((s) => s.type === t).length;
    return `<button class="secondary" data-type="${esc(t)}" aria-pressed="${ui.svcType === t}">${t === "all" ? "All" : `${glyph(t)}${esc(t)}`} <small>${n}</small></button>`;
  }).join("");
}

function renderServices() {
  const d = ui.data;
  if (!d) return;
  renderServiceFilters();
  const q = ui.svcFilter.toLowerCase();
  const shown = d.services.filter((s) => (ui.svcType === "all" || s.type === ui.svcType) &&
    (!q || `${s.name} ${s.entity_name} ${s.description}`.toLowerCase().includes(q)));
  const byThing = {};
  for (const s of shown) (byThing[s.thing] ||= []).push(s);
  const things = Object.keys(byThing).sort((a, b) => a.localeCompare(b));
  if (!things.length) {
    $("#services-list").innerHTML = `<div class="empty">${icon("search-x")}<h3>${d.services.length ? "No service matches" : "No services yet"}</h3>
      <p>${d.services.length ? "Change the search or show all services." : "Services appear when their tweets are heard."}</p></div>`;
    return;
  }
  const thingName = Object.fromEntries(d.things.map((t) => [t.id, t.name]));
  $("#services-list").innerHTML = things.map((tid) => {
    const types = [...new Set(byThing[tid].map((s) => s.type))].sort((a, b) => typeRank(a) - typeRank(b) || a.localeCompare(b));
    return `<section class="svc-thing">
      <h2>${esc(thingName[tid] || tid)} <code class="muted">#${esc(tid)}</code></h2>
      ${types.map((ty) => {
        const list = byThing[tid].filter((s) => s.type === ty).sort((a, b) => a.name.localeCompare(b.name));
        return `<h3>${glyph(ty)}${esc(ty || "Untyped")} services <small class="muted">${list.length}</small></h3>
          <article class="svc-list">${list.map(serviceRow).join("")}</article>`;
      }).join("")}
    </section>`;
  }).join("");
}

function serviceRow(s) {
  const key = `${s.thing}/${s.name}`;
  const res = ui.tryResults[key];
  const values = ui.tryValues[key] || [];
  const open = ui.tryOpen.has(key);
  return `<div class="svc enter${open ? " open" : ""}" data-key="${esc(key)}">
    <div class="svc-main">
      <code class="sig">${signature(s)}</code>
      <span class="svc-entity">${esc(s.entity_name)}${s.category ? `<small class="muted">${esc(s.category)}</small>` : ""}</span>
      <span class="svc-desc">${esc(s.description)}</span>
      <button class="tint sm" data-try="${esc(key)}" aria-expanded="${open}">${icon("play")}Try it</button>
    </div>
    <form class="svc-try" data-try-form="${esc(key)}"${open ? "" : " hidden"}>
      ${s.inputs.map((inp, i) => `<label>${esc(inp.name)}<input type="number" step="1" data-arg="${i}" value="${esc(values[i] ?? "")}"></label>`).join("")}
      <button type="submit" hidden></button>
      <output class="result ${res ? res.cls : ""}">${res ? esc(res.text) : ""}</output>
    </form>
  </div>`;
}

function setTry(row, open) {
  if (row.classList.contains("open") === open) return;
  const key = row.dataset.key, form = $(".svc-try", row);
  row.classList.toggle("open", open);
  $("[data-try]", row).setAttribute("aria-expanded", String(open));
  open ? ui.tryOpen.add(key) : ui.tryOpen.delete(key);
  form.hidden = !open;   // no height animation: it made the list reflow on every frame
  if (open) animate(form, { opacity: [0, 1] }, { duration: 0.15 });
}

async function runService(key) {
  const [thing, service] = key.split("/");
  const row = $(`.svc[data-key="${CSS.escape(key)}"]`);
  const args = $$("input[data-arg]", row).map((inp) => inp.value.trim());
  if (args.some((a) => !/^-?\d+$/.test(a))) return showResult(key, "err", "Every input needs a whole number.");
  setTry(row, true);
  showResult(key, "busy", "Calling…");
  try {
    const r = await post("/api/call", { thing, service, args: args.map(Number) });
    showResult(key, "ok", `${r.result === null ? "Done, no value returned" : `Returned ${r.result}`} in ${r.ms} ms`);
  } catch (e) {
    showResult(key, "err", e.message);
  }
}

function showResult(key, cls, text) {
  ui.tryResults[key] = { cls, text };
  const el = $(`.svc[data-key="${CSS.escape(key)}"] .result`);
  if (!el) return;
  el.className = `result ${cls}`;
  el.textContent = text;
  el.setAttribute("aria-busy", String(cls === "busy"));
  if (cls !== "busy") animate(el, { opacity: [0, 1], x: [-6, 0] }, { duration: 0.25 });
}

/* ------------------------------------------------------------ relationships */

// the graph uses the editor's look: blocks with a coloured band, curved links with chevrons;
// dagre only places the blocks (one column per step, fewer crossings)
let relRows = [], relEdges = [];

function highlightRels(idx) {
  const wrap = $("#graph");
  wrap.classList.toggle("hovering", idx.length > 0);
  const hotNodes = new Set(idx.flatMap((i) => [relEdges[i].a, relEdges[i].b]));
  $$(".g-edge", wrap).forEach((g) => g.classList.toggle("hot", idx.includes(+g.dataset.rel)));
  $$(".node", wrap).forEach((n) => n.classList.toggle("hot", hotNodes.has(n.dataset.key)));
  relRows.forEach((tr) => tr.classList.toggle("hot", idx.includes(+tr.dataset.rel)));
}

function renderRelationships(d) {
  const rels = d.relationships, wrap = $("#graph");
  if (!rels.length) {
    wrap.hidden = true;
    $("#relationships-list").innerHTML = `<div class="empty">${icon("waypoints")}<h3>No relationships heard</h3>
      <p>Relationships are declared in the IoT-DDL and tweeted by Atlas after the services. The middleware tweets them only
      from the first entities that have some, so put those entities first in the Builder.</p></div>`;
    return;
  }
  wrap.hidden = false;
  const svcInfo = Object.fromEntries(d.services.map((s) => [`${s.thing}/${s.name}`, s]));
  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: "LR", nodesep: 60, ranksep: 300, marginx: 8, marginy: 8 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const r of rels) for (const name of [r.first, r.second]) {
    const key = `${r.thing}/${name}`, s = svcInfo[key];
    if (g.hasNode(key)) continue;
    const ent = s ? s.entity_name : "not in the space";
    g.setNode(key, { name, s, ent, width: 240, height: 36 });   // the editor's block width
  }
  relEdges = rels.map((r, i) => ({ i, r, a: `${r.thing}/${r.first}`, b: `${r.thing}/${r.second}` }));
  relEdges.forEach((e) => g.setEdge(e.a, e.b, {}, `r${e.i}`));
  dagre.layout(g);

  const box = (k) => { const n = g.node(k); return { x: n.x - n.width / 2, y: n.y - n.height / 2, w: n.width, h: n.height }; };
  // the ends of the links spread along the sides of each block
  const outs = {}, ins = {};
  relEdges.forEach((e) => { (outs[e.a] ||= []).push(e); (ins[e.b] ||= []).push(e); });
  for (const list of Object.values(outs)) list.sort((p, q) => g.node(p.b).y - g.node(q.b).y).forEach((e, k, all) => { const n = box(e.a); e.sy = n.y + n.h * (k + 1) / (all.length + 1); });
  for (const list of Object.values(ins)) list.sort((p, q) => g.node(p.a).y - g.node(q.a).y).forEach((e, k, all) => { const n = box(e.b); e.ty = n.y + n.h * (k + 1) / (all.length + 1); });

  const W = g.graph().width, H = g.graph().height;
  // each name sits on its link, slid along the curve until it overlaps no other name
  const placed = [], labels = [];
  const edgesSVG = relEdges.map((e) => {
    const A = box(e.a), B = box(e.b), sx = A.x + A.w, tx = B.x;
    let p1, p2;
    if (tx > sx) { const c = Math.max(40, (tx - sx) / 2); p1 = [sx + c, e.sy]; p2 = [tx - c, e.ty]; }
    else { const low = Math.max(A.y + A.h, B.y + B.h) + 40; p1 = [sx + 80, low]; p2 = [tx - 80, low]; }   // a loop back
    const lw = e.r.name.length * 7.2 + 20;
    const at = (t) => { const u = 1 - t, k = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
      return [k[0] * sx + k[1] * p1[0] + k[2] * p2[0] + k[3] * tx, k[0] * e.sy + k[1] * p1[1] + k[2] * p2[1] + k[3] * e.ty]; };
    const free = ([x, y]) => placed.every((q) => Math.abs(q.x - x) > (q.w + lw) / 2 + 6 || Math.abs(q.y - y) > 28);
    const [mx, my] = [.5, .38, .62, .28, .72, .2, .8].map(at).find(free) || at(.5);
    placed.push({ x: mx, y: my, w: lw });
    labels.push(`<g class="g-edge g-lbl ${e.r.kind}" data-rel="${e.i}"><g class="lbl"><rect x="${mx - lw / 2}" y="${my - 11}" width="${lw}" height="22" rx="11"/><text x="${mx}" y="${my + 4}" text-anchor="middle">${esc(e.r.name)}</text></g></g>`);
    return `<g class="g-edge ${e.r.kind}" data-rel="${e.i}"><title>${esc(e.r.name)}: ${esc(e.r.description)}</title>
      <path class="hit" d="M${sx},${e.sy} C${p1} ${p2} ${tx},${e.ty}"/>
      <path class="line" d="M${sx},${e.sy} C${p1} ${p2} ${tx},${e.ty}" marker-end="url(#g-arrow-${e.r.kind})"/></g>`;
  }).join("") + labels.join("");   // names above every line
  const nodesHTML = g.nodes().map((k) => {
    const n = g.node(k), b = box(k);
    return `<div class="node${n.s ? ` t-${n.s.type.toLowerCase()}` : ""}" data-key="${esc(k)}" style="left:${b.x}px;top:${b.y}px" title="${esc(n.s ? n.s.description : "No thing tweets this service")}">
      <div class="n-head">${n.s ? glyph(n.s.type) : ""}<code>${esc(n.name)}</code><span class="n-ent">${esc(n.ent)}</span></div></div>`;
  }).join("");
  wrap.innerHTML = `<div class="g-world" style="width:${W}px;height:${H}px">
    <svg class="g-edges" width="${W}" height="${H}" aria-hidden="true"><defs>${["order", "condition", "other"].map((k) => `
      <marker id="g-arrow-${k}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M1 1L8.5 5L1 9" class="arrow k-${k}"/></marker>`).join("")}</defs>${edgesSVG}</svg>
    ${nodesHTML}</div>`;
  wrap.onmouseover = (ev) => {
    const edge = ev.target.closest(".g-edge"), nd = ev.target.closest(".node");
    if (edge) highlightRels([+edge.dataset.rel]);
    else if (nd) highlightRels(relEdges.filter((e) => e.a === nd.dataset.key || e.b === nd.dataset.key).map((e) => e.i));
    else highlightRels([]);
  };
  wrap.onmouseleave = () => highlightRels([]);

  const kindLabel = { order: "Order", condition: "Condition", other: "Other" };
  const kindHelp = { order: "B runs after A completes", condition: "B runs if A's result passes a test", other: "" };
  $("#relationships-list").innerHTML = `<article class="flush"><table class="data">
    <thead><tr><th>Relationship</th><th>Kind</th><th>Service A</th><th>Service B</th><th>What it means</th></tr></thead>
    <tbody>${rels.map((r, i) => `<tr class="enter" data-rel="${i}">
      <td class="name"><span class="dot k-${r.kind}"></span>${esc(r.name)}</td>
      <td><span class="kind ${r.kind}" data-tooltip="${kindHelp[r.kind]}">${kindLabel[r.kind]}</span><small class="muted">type ${esc(r.type)}</small></td>
      <td><code>${esc(r.first)}</code><small class="muted">${esc(r.first_entity || "not found")}</small></td>
      <td><code>${esc(r.second)}</code><small class="muted">${esc(r.second_entity || "not found")}</small></td>
      <td class="desc">${esc(r.description)}</td></tr>`).join("")}</tbody></table></article>`;
  relRows = $$("#relationships-list tr[data-rel]");
  relRows.forEach((tr) => {
    tr.addEventListener("mouseenter", () => highlightRels([+tr.dataset.rel]));
    tr.addEventListener("mouseleave", () => highlightRels([]));
  });
}

/* ------------------------------------------------------------ console */

function addLog(ev) {
  const box = $("#console");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  const row = document.createElement("div");
  row.className = `log ${ev.level}`;
  row.dataset.source = ev.source;
  row.hidden = Boolean(ui.consoleFilter) && ev.source !== ui.consoleFilter;
  const t = new Date(ev.t * 1000).toLocaleTimeString([], { hour12: false });
  row.innerHTML = `<span class="t">${t}</span><span class="src">${esc(ev.source)}</span><span class="txt">${esc(ev.text)}</span>`;
  box.appendChild(row);
  while (box.children.length > 600) box.firstChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
}

/* ------------------------------------------------------------ events */

function bind() {
  $$(".tabs button").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  $(".tabs").addEventListener("keydown", (ev) => {   // arrow keys move between tabs
    if (!["ArrowLeft", "ArrowRight"].includes(ev.key)) return;
    const tabs = $$(".tabs button"), i = tabs.indexOf(document.activeElement);
    const next = tabs[(i + (ev.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    next.focus(); switchTab(next.dataset.tab);
  });

  document.addEventListener("click", (ev) => {
    const go = ev.target.closest("[data-goto]");
    if (go) {
      switchTab("services");
      ui.svcFilter = ""; $("#svc-filter").value = ""; ui.svcType = "all";
      renderServices();
      const row = $(`.svc[data-key="${CSS.escape(go.dataset.goto)}"]`);
      if (row) {
        row.scrollIntoView({ block: "center" });
        animate(row, { backgroundColor: ["color-mix(in srgb, var(--pico-primary) 22%, transparent)", "rgba(0,0,0,0)"] }, { duration: 1.4, ease: "easeOut" });
      }
    }
    const tryBtn = ev.target.closest("[data-try]");
    const svcRow = ev.target.closest(".svc");
    if (svcRow && !ev.target.closest("button, input, label, a")) {   // a click on the row shows or hides inputs and result
      if ($("input[data-arg]", svcRow) || ui.tryResults[svcRow.dataset.key]) setTry(svcRow, !svcRow.classList.contains("open"));
    }
    if (tryBtn) {   // no inputs: call at once; with inputs the first click shows them, the next one calls
      const row = tryBtn.closest(".svc"), firstInput = $("input[data-arg]", row);
      if (firstInput && !row.classList.contains("open")) { setTry(row, true); firstInput.focus(); }
      else runService(tryBtn.dataset.try);
    }
    const stopBtn = ev.target.closest("[data-stop-run]");
    if (stopBtn) stopRun(stopBtn.dataset.stopRun);

    const edit = ev.target.closest("[data-addr-edit]");
    if (edit) {
      ev.preventDefault();
      ui.addrEditing = edit.dataset.addrEdit; ui.addrError = "";
      ui.sig = {}; ui.scanThingsHTML = null; render();
      const inp = $(`[data-addr-form="${CSS.escape(ui.addrEditing)}"] input`);
      if (inp) { inp.focus(); inp.select(); }
    }
    if (ev.target.closest("[data-addr-cancel]")) { ui.addrEditing = null; ui.addrError = ""; ui.sig = {}; ui.scanThingsHTML = null; render(); }
    if (ev.target.closest("[data-addr-reset]")) saveAddress(ui.addrEditing, "");
  });
  document.addEventListener("submit", (ev) => {
    const addr = ev.target.closest("[data-addr-form]");
    if (addr) { ev.preventDefault(); ui.scanThingsHTML = null; saveAddress(addr.dataset.addrForm, addr.elements.ip.value); }
    const call = ev.target.closest("[data-try-form]");
    if (call) { ev.preventDefault(); runService(call.dataset.tryForm); }
  });
  document.addEventListener("input", (ev) => {
    const inp = ev.target.closest(".svc input[data-arg]");
    if (inp) (ui.tryValues[inp.closest(".svc").dataset.key] ||= [])[+inp.dataset.arg] = inp.value;
  });

  $("#svc-filter").addEventListener("input", (ev) => { ui.svcFilter = ev.target.value; renderServices(); });
  $("#svc-types").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-type]");
    if (b) { ui.svcType = b.dataset.type; renderServices(); }
  });

  const rescan = async () => {
    ui.freezeDismissed = false; ui.sig = {}; ui.ring = {}; ui.tally = {}; ui.scanThingsHTML = null;
    $("#tally").dataset.kinds = "";
    await post("/api/rescan").catch(() => {});
    await refresh();
  };
  $("#rescan").addEventListener("click", rescan);
  $("#freeze-rescan").addEventListener("click", rescan);
  $("#freeze-cancel").addEventListener("click", async () => {
    await post("/api/rescan/cancel").catch(() => {});
    ui.sig = {};
    await refresh();
  });
  $("#freeze-continue").addEventListener("click", () => { ui.freezeDismissed = true; closeFreeze(); });
  $("#freeze").addEventListener("cancel", (ev) => ev.preventDefault());   // Esc does not skip the scan
  $("#console-source").addEventListener("change", (ev) => {
    ui.consoleFilter = ev.target.value;
    $$("#console .log").forEach((r) => { r.hidden = Boolean(ui.consoleFilter) && r.dataset.source !== ui.consoleFilter; });
  });
  $("#runs-clear").addEventListener("click", async () => {
    await post("/api/runs/clear").catch(() => {});
    ui.runsSig = null;
    await refresh();
  });
  $("#console-clear").addEventListener("click", () => { $("#console").innerHTML = ""; });

    window.addEventListener("resize", () => moveInk(true));
}

lucide.createIcons({ attrs: { class: "ico" } });
bind();
switchTab(location.hash.slice(1) || "things", true);
pollState();
pollEvents();
