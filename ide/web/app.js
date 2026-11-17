"use strict";
/* Atlas IoT App IDE: browser side.
   Polls the IDE server (/api/state, /api/events) and renders the space meta information,
   the startup scan, the Things, Services and Relationships tabs, the app status panel and
   the console. No external libraries: the IDE must work offline at the demo. */

// line icons (lucide style: 24x24 grid, 1.5 stroke); icon("save") returns the inline SVG
const ICONS = {
  save: '<path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7"/><path d="M7 3v4a1 1 0 0 0 1 1h7"/>',
  "save-as": '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2"/><path d="M14.5 12v6M11.5 15h6"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  eraser: '<path d="m7 21-4.3-4.3a1 1 0 0 1 0-1.4l10-10a1 1 0 0 1 1.4 0l5.6 5.6a1 1 0 0 1 0 1.4L13 19"/><path d="M22 21H7"/><path d="m5 11 9 9"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  minus: '<path d="M5 12h14"/>',
  pencil: '<path d="M21.2 6.8a2.8 2.8 0 0 0-4-4L3.5 16.5 3 21l4.5-.5z"/><path d="m15 5 4 4"/>',
  "folder-open": '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
  check: '<path d="M21.8 10A10 10 0 1 1 17 3.3"/><path d="m9 11 3 3L22 4"/>',
  "arrow-left": '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  fit: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
  play: '<path d="M6 4.5v15a1 1 0 0 0 1.5.86l12.4-7.5a1 1 0 0 0 0-1.72L7.5 3.64A1 1 0 0 0 6 4.5z"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
};
const icon = (name) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ""}</svg>`;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const svgNS = "http://www.w3.org/2000/svg";

const ui = {
  data: null,
  sig: {},                 // last rendered data per section, to re-render only on changes
  freezeDismissed: false,  // the developer opened the IDE after a scan timeout
  eventsSince: 0,
  consoleFilter: "",
  svcFilter: "",
  svcType: "all",
  tryOpen: new Set(),      // services whose "try" panel is open
  tryValues: {},           // values typed in the "try" inputs
  tryResults: {},
  addrEditing: null,       // thing whose address is being edited
  addrError: "",
};

// one small mark per service Type as tweeted (Report, Action, Condition)
const glyph = (type) => GLYPHS[type] || GLYPHS.Other;
const GLYPHS = {
  Report: '<svg class="glyph t-report" viewBox="0 0 10 10" aria-hidden="true"><circle cx="5" cy="5" r="3.7" stroke-width="1.6"/><circle cx="5" cy="5" r="1.4" fill="currentColor" stroke="none"/></svg>',
  Action: '<svg class="glyph t-action" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.8 1.2L8.8 5L1.8 8.8Z" fill="currentColor" stroke="none"/></svg>',
  Condition: '<svg class="glyph t-condition" viewBox="0 0 10 10" aria-hidden="true"><path d="M5 1L9 5L5 9L1 5Z" fill="currentColor" stroke="none"/></svg>',
  Other: '<svg class="glyph" viewBox="0 0 10 10" aria-hidden="true"><circle cx="5" cy="5" r="2.5" fill="currentColor" stroke="none"/></svg>',
};
const TYPE_ORDER = ["Report", "Condition", "Action"];
const typeRank = (t) => (TYPE_ORDER.includes(t) ? TYPE_ORDER.indexOf(t) : TYPE_ORDER.length);

/* ------------------------------------------------------------ server */

async function getJSON(url, opts) {
  const res = await fetch(url, Object.assign({ cache: "no-store" }, opts));
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || res.statusText), { body });
  return body;
}
const post = (url, body) => getJSON(url, { method: "POST", body: JSON.stringify(body || {}) });

async function pollState() {
  let delay = 1000;
  try {
    ui.data = await getJSON("/api/state");
    render();
    // faster while an app runs, so the status panel and the editor follow it
    if (ui.data.scan.state === "ready") delay = (ui.data.runs || []).some((r) => r.status === "active") ? 800 : 2500;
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
  $("#brand-sub").textContent = d.spaces.length ? `IoT apps for the ${d.spaces.join(", ")} space` : "IoT apps for Atlas smart spaces";
  const state = s.state === "scanning" ? ["scanning", "Listening"]
    : s.reason === "complete" ? ["ok", "Scan completed"] : ["warn", "Incomplete"];
  $("#meta").innerHTML = [
    metaItem("IDE address", esc(`${m.ide_ip}:${m.ide_port}`)),
    metaItem("Smart space", esc(d.spaces.join(", ") || "none yet")),
    metaItem(d.things.length === 1 ? `${d.things[0].name} address` : "Thing addresses",
      esc(d.things.map((t) => t.ip).join(", ") || "none heard yet")),
    metaItem("Scan", `<span class="state ${state[0]}">${state[1]}</span>`),
  ].join("");
}

/* ------------------------------------------------------------ addresses */



function addressHTML(t) {
  if (ui.addrEditing === t.id) {
    return `<form class="addr-edit" data-addr-form="${esc(t.id)}">
      <input name="ip" value="${esc(t.ip)}" aria-label="Address of ${esc(t.id)}" autocomplete="off" spellcheck="false">
      <button class="btn small" type="submit">Save</button>
      ${t.ip_source === "manual" ? '<button class="btn quiet small" type="button" data-addr-reset>Use detected</button>' : ""}
      <button class="btn quiet small" type="button" data-addr-cancel>Cancel</button>
      ${ui.addrError ? `<span class="err">${esc(ui.addrError)}</span>` : ""}
    </form>`;
  }
  return `<code>${esc(t.ip)}:${esc(t.port)}</code>${t.ip_source === "manual" ? ' <span class="src">set by hand</span>' : ""}
    <button class="link" data-addr-edit="${esc(t.id)}">Change</button>`;
}

async function saveAddress(thing, ip) {
  try {
    await post("/api/address", { thing, ip });
    ui.addrEditing = null; ui.addrError = "";
    ui.data = await getJSON("/api/state");
  } catch (e) {
    ui.addrError = e.message;
  }
  ui.sig = {};
  render();
}

/* ------------------------------------------------------------ startup scan (freeze) */

// Tweet Types: the counters show only the types received; the known ones only get a preferred
// order and colour (CSS classes), any other type gets a fallback colour, without code changes
const KNOWN_KINDS = ["Identity_Thing", "Identity_Language", "Identity_Entity", "Service", "Relationship"];
const FALLBACK_COLOURS = ["#7fc8c8", "#e6a06b", "#b9a3e3", "#a8c97a", "#e08aa0"];
// only the types actually received: the known ones in their usual order, then any new type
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

function renderRing(things, scanning) {
  const C = 100, shown = things.slice(0, 3);
  const radii = [86, 70, 54];
  let out = "";
  if (!shown.length) out += `<circle class="track" cx="${C}" cy="${C}" r="${radii[0]}"/>`;
  shown.forEach((t, k) => {
    const r = radii[k], n = t.cycle.length;
    out += t.complete
      ? `<circle class="closed" cx="${C}" cy="${C}" r="${r}"/>`
      : `<circle class="track" cx="${C}" cy="${C}" r="${r}"/>`;
    const step = t.complete ? 360 / n : Math.min(12, 340 / Math.max(n, 1));
    t.cycle.forEach((kind, i) => {
      const a = (i * step - 90) * Math.PI / 180;
      const x1 = C + (r - 5) * Math.cos(a), y1 = C + (r - 5) * Math.sin(a);
      const x2 = C + (r + 5) * Math.cos(a), y2 = C + (r + 5) * Math.sin(a);
      const ok = t.complete || i < t.confirmed ? " ok" : "";
      const col = kindColour(kind);
      out += `<line class="tick ${kindClass(kind)}${ok}"${col ? ` style="stroke:${col}"` : ""} x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"/>`;
    });
  });
  const heard = things.reduce((a, t) => a + t.cycle.length, 0);
  out += `<text x="${C}" y="${C + 6}" text-anchor="middle">${heard}</text>
          <text class="small" x="${C}" y="${C + 24}" text-anchor="middle">tweets heard</text>`;
  $("#ring").innerHTML = out;
}

function renderFreeze(d) {
  const s = d.scan, el = $("#freeze");
  const scanning = s.state === "scanning";
  const timedOut = s.state === "ready" && s.reason !== "complete";
  renderRing(d.things, scanning);
  // one counter per "Tweet Type" exactly as Atlas sends it: distinct tweets heard, as in the ring
  const heard = (kind) => d.things.reduce((a, t) => a + t.cycle.filter((k) => k === kind).length, 0);
  $("#tally").innerHTML = kindsHeard(d.things).map((kind) => {
    const col = kindColour(kind);
    return `<div><dt><i class="tick-key ${kindClass(kind)}"${col ? ` style="background:${col}"` : ""}></i><code>${esc(kind)}</code></dt><dd>${heard(kind)}</dd></div>`;
  }).join("");

  if (ui.addrEditing === null || !$("#scan-things [data-addr-form]")) {
    $("#scan-things").innerHTML = d.things.length ? d.things.map((t) => `
      <div class="scan-thing">
        <span><b>${esc(t.name)}</b> <span class="id">${esc(t.id)}</span></span>
        <span class="st ${t.complete ? "ok" : ""}">${t.complete ? "Cycle heard twice, nothing missing"
          : t.confirmed ? `Checking the cycle again, ${t.confirmed} of ${t.cycle.length}` : `${t.cycle.length} ${t.cycle.length === 1 ? "tweet" : "tweets"} so far`}</span>
        <div class="addr">Address ${addressHTML(t)}</div>
      </div>`).join("") : '<p class="scan-none">No thing heard yet</p>';
  }
  renderLastTweet(s.last_tweet);
  $("#timer-fill").style.width = `${Math.min(100, (100 * s.elapsed) / s.timeout)}%`;
  $("#scan-elapsed").textContent = scanning
    ? `${Math.round(s.elapsed)} s, at most ${Math.round(s.timeout)} s`
    : `Scan finished in ${Math.round(s.ready_at - s.started)} s`;

  if (scanning) {
    el.classList.remove("hidden", "done");
    $("#freeze-title").textContent = "Listening to the smart space";
    const second = d.things.length > 0 && d.things.every((t) => t.heard_once);
    $("#freeze-sub").textContent = second
      ? "Every thing has sent its whole cycle once. The IDE is now checking it a second time and opens by itself when it is done."
      : "Every Atlas thing repeats the same cycle of tweets. The IDE opens once it has heard each cycle twice.";
    $("#freeze-actions").hidden = true;
    $("#freeze-cancel").hidden = !s.cancellable;   // only a rescan from the running IDE can be cancelled
  } else if (timedOut && !ui.freezeDismissed) {
    $("#freeze-cancel").hidden = true;
    el.classList.remove("hidden");
    el.classList.add("done");
    $("#freeze-title").textContent = s.reason === "timeout-empty" ? "No Atlas thing answered" : "The scan is incomplete";
    $("#freeze-sub").textContent = s.reason === "timeout-empty"
      ? "No tweet arrived. Start Atlas on the things and check that this computer is on the same network, then scan again."
      : "Some things did not finish their tweet cycle in time. You can open the IDE with what it knows, or scan again.";
    $("#freeze-actions").hidden = false;
  } else if (!el.classList.contains("hidden")) {
    $("#freeze-cancel").hidden = true;
    el.classList.add("done");
    $("#freeze-title").textContent = "Scan completed";
    $("#freeze-sub").textContent = `${d.things.length} thing, ${d.services.length} services and ${d.relationships.length} relationships.`;
    if (!ui.addrEditing) setTimeout(() => { if (ui.data.scan.state === "ready") el.classList.add("hidden"); }, 900);
  }
}

// the tweet just received, exactly as it arrived
function renderLastTweet(lt) {
  if (!lt) return;
  const col = kindColour(lt.kind);
  $("#last-tweet-meta").innerHTML = `<i class="tick-key ${kindClass(lt.kind)}"${col ? ` style="background:${col}"` : ""}></i>
    <code>${esc(lt.kind)}</code> from ${esc(lt.ip)}, ${Math.round(lt.age)} s ago`;
  if (lt.raw === ui.lastRaw) return;
  ui.lastRaw = lt.raw;
  let text, valid = true;
  try {
    text = JSON.stringify(JSON.parse(lt.raw), null, 2);
  } catch (e) {
    valid = false;
    text = lt.raw.trim().replace(/^\{\s*/, "{\n  ").replace(/\s*\}$/, "\n}").replace(/",\s*"/g, '",\n  "');
  }
  $("#last-tweet-body").textContent = text;
  $("#last-tweet-note").hidden = valid;
}

/* ------------------------------------------------------------ status panel (running apps) */

const RUN_LABEL = { active: "Active", stopped: "Stopped", completed: "Completed", failed: "Failed" };

function renderRuns(runs) {
  const sig = JSON.stringify(runs.map((r) => [r.id, r.status, r.detail, r.steps]));
  if (sig === ui.runsSig) return;
  ui.runsSig = sig;
  $("#runs-clear").hidden = !runs.some((r) => r.status !== "active");
  const box = $("#status-body");
  if (!runs.length) { box.innerHTML = '<p class="pane-empty">No app has run since the IDE started</p>'; return; }
  const time = (t) => new Date(t * 1000).toLocaleTimeString([], { hour12: false });
  box.innerHTML = `<table class="runs"><tbody>${runs.map((r) => `<tr class="run-${r.status}">
    <td class="r-name">${esc(r.name)}<span class="r-detail" title="${esc(r.detail)}">${esc(r.detail || "starting")}</span></td>
    <td class="r-time">${time(r.started)}</td>
    <td class="r-status"><span class="r-dot"></span>${RUN_LABEL[r.status] || esc(r.status)}</td>
    <td class="r-act">${r.status === "active" ? `<button class="btn quiet small icon-only" data-stop-run="${esc(r.id)}" title="Stop ${esc(r.name)}" aria-label="Stop ${esc(r.name)}">${icon("stop")}</button>` : ""}</td>
  </tr>`).join("")}</tbody></table>`;
}

async function stopRun(id) {
  try { await post("/api/runs/stop", { id }); } catch (e) { /* the panel shows the real state */ }
  ui.data = await getJSON("/api/state").catch(() => ui.data);
  if (ui.data) render();
}

/* ------------------------------------------------------------ tabs */

function render() {
  const d = ui.data;
  renderMeta(d);
  renderFreeze(d);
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
    if (el) el.textContent = `Last tweet ${Math.round(t.last_tweet_s)} s ago`;
  }
}

function switchTab(name) {
  if (!$(`#tab-${name}`)) name = "things";
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
  $$(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${name}`));
}

/* ------------------------------------------------------------ things */

function renderThings(d) {
  if (!d.things.length) {
    $("#tab-things").innerHTML = `<div class="empty"><h3>No things yet</h3>
      <p>A thing appears here as soon as its identity tweet is heard. Start Atlas on the things, then scan again.</p></div>`;
    return;
  }
  const typeOf = Object.fromEntries(d.services.map((s) => [`${s.thing}/${s.name}`, s.type]));
  $("#tab-things").innerHTML = d.things.map((t) => {
    const facts = [
      ["Smart space", esc(t.space)], ["Address", addressHTML(t)], ["Network", esc(t.network)],
      ["Protocol", esc(t.protocol)], ["Owner", esc(t.owner)], ["Operating system", esc(t.os)],
      ["Vendor", esc(t.vendor)], ["Model", esc(t.model)],
    ].filter(([, v]) => v);
    return `<article class="thing sheet">
      <div class="thing-top">
        <div>
          <h2 class="thing-name">${esc(t.name)}</h2>
          <span class="thing-id">Thing ID <code>${esc(t.id)}</code></span>
          <p class="thing-desc">${esc(t.description) || "This thing tweets no description."}</p>
          <div class="thing-status">
            <span class="${t.complete ? "good" : "bad"}">${t.complete ? "Tweet cycle heard twice, nothing missing" : "Tweet cycle not confirmed yet"}</span>
            <span data-last="${esc(t.id)}">Last tweet ${Math.round(t.last_tweet_s)} s ago</span>
          </div>
        </div>
        <dl class="facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
      </div>
      <div class="parts">
        <h3>Entities</h3>
        <p class="lead">${t.entities.length} entities, ${t.n_services} services, ${t.n_relationships} relationships</p>
        <table class="grid">
          <thead><tr><th>Entity</th><th>Description</th><th>Services</th></tr></thead>
          <tbody>${t.entities.map((e) => `<tr>
            <td class="name">${esc(e.name)}<span class="sub">${esc(e.id)}, ${esc(e.type.toLowerCase())}</span></td>
            <td class="desc">${esc(e.description)}</td>
            <td><div class="svc-tags">${e.services.map((n) => {
              const ty = typeOf[`${t.id}/${n}`] || "";
              return `<button class="svc-tag" data-goto="${esc(t.id)}/${esc(n)}" title="${esc(ty)} service">${glyph(ty)}${esc(n)}</button>`;
            }).join("") || '<span class="sub">none</span>'}</div></td></tr>`).join("")}</tbody>
        </table>
        ${Object.entries(t.other || {}).map(([kind, items]) => {
          const keys = [...new Set(items.flatMap((f) => Object.keys(f)))];
          return `<h3 class="other-title">${esc(kind)}</h3>
          <p class="lead">${items.length} tweet${items.length === 1 ? "" : "s"} of a type the IDE has no special view for, shown as received</p>
          <table class="grid"><thead><tr>${keys.map((k) => `<th>${esc(k)}</th>`).join("")}</tr></thead>
          <tbody>${items.map((f) => `<tr>${keys.map((k) => `<td>${esc(f[k] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
        }).join("")}
      </div>
    </article>`;
  }).join("");
}

/* ------------------------------------------------------------ services */

function signature(s) {
  const params = s.inputs.map((i) => `<span class="param">${esc(i.name)}</span><span class="type">: ${esc(i.type)}</span>`).join(", ");
  return `<span class="name">${esc(s.name)}</span>(${params})<span class="type">: ${esc(s.output)}</span>`;
}

function renderServiceFilters() {
  const types = [...new Set(ui.data.services.map((s) => s.type))].sort((a, b) => typeRank(a) - typeRank(b) || a.localeCompare(b));
  if (ui.svcType !== "all" && !types.includes(ui.svcType)) ui.svcType = "all";
  $("#svc-types").innerHTML = ["all", ...types].map((t) =>
    `<button data-type="${esc(t)}" aria-pressed="${ui.svcType === t}">${t === "all" ? "All" : esc(t)}</button>`).join("");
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
    $("#services-list").innerHTML = `<div class="empty"><h3>${d.services.length ? "No service matches" : "No services yet"}</h3>
      <p>${d.services.length ? "Change the search or show all services." : "Services appear when their tweets are heard."}</p></div>`;
    return;
  }
  const thingName = Object.fromEntries(d.things.map((t) => [t.id, t.name]));
  $("#services-list").innerHTML = things.map((tid) => {
    const types = [...new Set(byThing[tid].map((s) => s.type))].sort((a, b) => typeRank(a) - typeRank(b) || a.localeCompare(b));
    return `<div class="svc-thing">
      <h3>${esc(thingName[tid] || tid)}</h3><span class="sub">Thing <code>${esc(tid)}</code>, in alphabetical order</span>
      ${types.map((ty) => {
        const list = byThing[tid].filter((s) => s.type === ty);
        return `<div class="svc-group">
          <h4>${glyph(ty)}${esc(ty || "Untyped")} services <span>${list.length}</span></h4>
          <div class="svc-list">${list.map(serviceRow).join("")}</div></div>`;
      }).join("")}
    </div>`;
  }).join("");
}

function inputField(inp, i, value) {
  return `<label>${esc(inp.name)}<input type="number" step="1" data-arg="${i}" value="${esc(value ?? "")}"></label>`;
}

function serviceRow(s) {
  const key = `${s.thing}/${s.name}`;
  const res = ui.tryResults[key];
  const values = ui.tryValues[key] || [];
  return `<div class="svc ${ui.tryOpen.has(key) ? "open" : ""}" data-key="${esc(key)}">
    <div class="svc-main">
      <div><div class="sig">${signature(s)}</div><div class="svc-entity">${esc(s.entity_name)}${s.category ? `, ${esc(s.category)}` : ""}</div></div>
      <div class="svc-desc">${esc(s.description)}</div>
      <button class="btn quiet small" data-try="${esc(key)}" aria-expanded="${ui.tryOpen.has(key)}">${icon("play")}Try it</button>
    </div>
    <div class="svc-try">
      ${s.inputs.map((inp, i) => inputField(inp, i, values[i])).join("")}
      <button class="btn small" data-run="${esc(key)}">${icon("play")}Call ${esc(s.name)}</button>
      <span class="result ${res ? res.cls : ""}" role="status">${res ? esc(res.text) : ""}</span>
    </div>
  </div>`;
}

async function runService(key) {
  const [thing, service] = key.split("/");
  const row = $(`.svc[data-key="${CSS.escape(key)}"]`);
  const args = $$("input[data-arg]", row).map((inp) => inp.value.trim());
  if (args.some((a) => !/^-?\d+$/.test(a))) return showResult(key, "err", "Every input needs a whole number.");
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
  if (el) { el.className = `result ${cls}`; el.textContent = text; }
}

/* ------------------------------------------------------------ relationships */

const NODE_W = 200, NODE_H = 52, COL_GAP = 230, ROW_GAP = 26, PAD = 26;

function renderRelationships(d) {
  const rels = d.relationships, wrap = $("#graph");
  if (!rels.length) {
    wrap.innerHTML = `<div class="empty"><h3>No relationships heard</h3>
      <p>Relationships are declared in the IoT-DDL and tweeted by Atlas after the services. The middleware tweets them only
      from the first entities that have some, so put those entities first in the Builder.</p></div>`;
    $("#relationships-list").innerHTML = "";
    return;
  }
  const svcInfo = Object.fromEntries(d.services.map((s) => [`${s.thing}/${s.name}`, s]));

  // nodes: the services in a relationship; one column per depth (longest path)
  const nodes = {}, edges = [];
  const node = (thing, name) => (nodes[`${thing}/${name}`] ||= { key: `${thing}/${name}`, thing, name, depth: 0, out: [], in: [] });
  rels.forEach((r, i) => {
    const a = node(r.thing, r.first), b = node(r.thing, r.second);
    const e = { i, r, a, b };
    edges.push(e); a.out.push(e); b.in.push(e);
  });
  const list = Object.values(nodes);
  for (let pass = 0; pass < list.length; pass++) {   // bounded, so a cycle cannot loop forever
    let changed = false;
    for (const e of edges) if (e.a !== e.b && e.b.depth < e.a.depth + 1 && e.a.depth + 1 < list.length) { e.b.depth = e.a.depth + 1; changed = true; }
    if (!changed) break;
  }
  const cols = [];
  for (const n of list) (cols[n.depth] ||= []).push(n);
  const entityOf = (n) => svcInfo[n.key]?.entity_name || "";
  cols.forEach((col) => col.sort((x, y) => entityOf(x).localeCompare(entityOf(y)) || x.name.localeCompare(y.name)));
  // fewer crossings: order each column by the mean position of its neighbours (barycenter sweeps)
  const pos = () => cols.forEach((col) => col.forEach((n, i) => { n.pos = i; }));
  const bary = (col, pick) => {
    col.forEach((n) => { const nb = pick(n); n.b = nb.length ? nb.reduce((a, m) => a + m.pos, 0) / nb.length : n.pos; });
    col.sort((x, y) => x.b - y.b || x.pos - y.pos);
  };
  pos();
  for (let sweep = 0; sweep < 4; sweep++) {
    for (let c = 1; c < cols.length; c++) { bary(cols[c], (n) => n.in.map((e) => e.a)); pos(); }
    for (let c = cols.length - 2; c >= 0; c--) { bary(cols[c], (n) => n.out.map((e) => e.b)); pos(); }
  }
  const maxRows = Math.max(...cols.map((c) => c.length));
  const height = PAD * 2 + maxRows * NODE_H + (maxRows - 1) * ROW_GAP;
  const width = PAD * 2 + cols.length * NODE_W + (cols.length - 1) * COL_GAP;
  cols.forEach((col, ci) => {
    const colH = col.length * NODE_H + (col.length - 1) * ROW_GAP;
    col.forEach((n, ri) => { n.x = PAD + ci * (NODE_W + COL_GAP); n.y = (height - colH) / 2 + ri * (NODE_H + ROW_GAP); });
  });
  for (const n of list) {   // spread the ends of the links along the sides of each box
    n.out.sort((p, q) => p.b.y - q.b.y).forEach((e, k, arr) => { e.sy = n.y + NODE_H * (k + 1) / (arr.length + 1); });
    n.in.sort((p, q) => p.a.y - q.a.y).forEach((e, k, arr) => { e.ty = n.y + NODE_H * (k + 1) / (arr.length + 1); });
  }

  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", width);
  svg.setAttribute("height", height);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Graph of ${rels.length} relationships between ${list.length} services`);
  svg.innerHTML = `<defs>${["order", "condition", "other"].map((k) => `
    <marker id="arrow-${k}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 1L9 5L0 9z" style="fill:var(--${k === "other" ? "faint" : k});stroke:none"/></marker>`).join("")}</defs>`;

  const placed = [];
  for (const e of edges) {
    const sx = e.a.x + NODE_W, sy = e.sy, tx = e.b.x, ty = e.ty;
    let p1, p2;
    if (tx > sx) {
      const c = Math.max(40, (tx - sx) / 2);
      p1 = [sx + c, sy]; p2 = [tx - c, ty];
    } else {   // link back to an earlier column (cycle): loop below the boxes
      const low = Math.max(e.a.y, e.b.y) + NODE_H + 40;
      p1 = [sx + 80, low]; p2 = [tx - 80, low];
    }
    const at = (t) => {   // point of the cubic Bezier at t
      const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, dd = t * t * t;
      return [a * sx + b * p1[0] + c * p2[0] + dd * tx, a * sy + b * p1[1] + c * p2[1] + dd * ty];
    };
    const label = e.r.name, lw = label.length * 6.6 + 14, lh = 19;
    let mx, my;   // slide the label along its link until it covers no other label
    for (const t of [0.5, 0.36, 0.64, 0.27, 0.73, 0.43, 0.57, 0.2, 0.8]) {
      [mx, my] = at(t);
      const box = [mx - lw / 2 - 3, my - lh / 2 - 2, mx + lw / 2 + 3, my + lh / 2 + 2];
      if (!placed.some((o) => box[0] < o[2] && o[0] < box[2] && box[1] < o[3] && o[1] < box[3]) || t === 0.8) { placed.push(box); break; }
    }
    const g = document.createElementNS(svgNS, "g");
    g.setAttribute("class", `g-edge ${e.r.kind}`);
    g.dataset.rel = e.i;
    g.innerHTML = `<title>${esc(e.r.name)}: ${e.r.kind === "order" ? "after" : "if"} ${esc(e.r.first)}, run ${esc(e.r.second)}. ${esc(e.r.description)}</title>
      <path class="line" d="M${sx},${sy} C${p1} ${p2} ${tx},${ty}" marker-end="url(#arrow-${e.r.kind})"/>
      <g class="lbl"><rect x="${mx - lw / 2}" y="${my - lh / 2}" width="${lw}" height="${lh}" rx="3"/>
      <text x="${mx}" y="${my + 4}" text-anchor="middle">${esc(label)}</text></g>`;
    svg.appendChild(g);
  }
  for (const n of list) {
    const s = svcInfo[n.key];
    const g = document.createElementNS(svgNS, "g");
    g.setAttribute("class", `g-node ${s ? `t-${s.type.toLowerCase()}` : ""}`);
    g.dataset.key = n.key;
    g.innerHTML = `<title>${esc(n.name)}${s ? `: ${esc(s.description)}` : ": no thing tweets this service"}</title>
      <rect class="box" x="${n.x}" y="${n.y}" width="${NODE_W}" height="${NODE_H}" rx="3"/>
      <rect class="bar" x="${n.x}" y="${n.y}" width="5" height="${NODE_H}"/>
      <text x="${n.x + 16}" y="${n.y + 22}">${esc(n.name)}</text>
      <text class="sub" x="${n.x + 16}" y="${n.y + 40}">${esc(s ? `${s.entity_name}, ${s.type}` : "not found in the space")}</text>`;
    svg.appendChild(g);
  }
  wrap.replaceChildren(svg);

  const highlight = (relIdx) => {   // a service with its links, or one link
    svg.classList.toggle("hovering", relIdx.length > 0);
    $$(".g-edge", svg).forEach((g) => g.classList.toggle("hot", relIdx.includes(+g.dataset.rel)));
    const hotNodes = new Set(relIdx.flatMap((i) => [edges[i].a.key, edges[i].b.key]));
    $$(".g-node", svg).forEach((g) => g.classList.toggle("hot", hotNodes.has(g.dataset.key)));
    $$("#relationships-list tr[data-rel]").forEach((tr) => tr.classList.toggle("hot", relIdx.includes(+tr.dataset.rel)));
  };
  svg.addEventListener("mouseover", (ev) => {
    const edge = ev.target.closest(".g-edge"), nd = ev.target.closest(".g-node");
    if (edge) highlight([+edge.dataset.rel]);
    else if (nd) highlight(edges.filter((e) => e.a.key === nd.dataset.key || e.b.key === nd.dataset.key).map((e) => e.i));
  });
  svg.addEventListener("mouseleave", () => highlight([]));

  const kindLabel = { order: "Order", condition: "Condition", other: "Other" };
  $("#relationships-list").innerHTML = `<div class="sheet"><table class="grid">
    <thead><tr><th>Relationship</th><th>Kind</th><th>Service A</th><th>Service B</th><th>What it means</th></tr></thead>
    <tbody>${rels.map((r, i) => `<tr data-rel="${i}">
      <td class="name">${esc(r.name)}<span class="sub">${esc(r.thing)}, type ${esc(r.type)}</span></td>
      <td><span class="kind ${r.kind}">${kindLabel[r.kind]}</span></td>
      <td><code>${esc(r.first)}</code><span class="sub">${esc(r.first_entity || "not found")}</span></td>
      <td><code>${esc(r.second)}</code><span class="sub">${esc(r.second_entity || "not found")}</span></td>
      <td class="desc">${esc(r.description)}</td></tr>`).join("")}</tbody></table></div>`;
  $$("#relationships-list tr[data-rel]").forEach((tr) => {
    tr.addEventListener("mouseenter", () => highlight([+tr.dataset.rel]));
    tr.addEventListener("mouseleave", () => highlight([]));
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
      ui.svcFilter = "";
      $("#svc-filter").value = "";
      ui.svcType = "all";
      renderServices();
      const row = $(`.svc[data-key="${CSS.escape(go.dataset.goto)}"]`);
      if (row) { row.scrollIntoView({ block: "center" }); row.classList.add("flash"); setTimeout(() => row.classList.remove("flash"), 1500); }
    }
    const tryBtn = ev.target.closest("[data-try]");
    if (tryBtn) {
      const key = tryBtn.dataset.try, row = tryBtn.closest(".svc");
      const open = row.classList.toggle("open");
      tryBtn.setAttribute("aria-expanded", String(open));
      open ? ui.tryOpen.add(key) : ui.tryOpen.delete(key);
      if (open) ($("input", row) || $("[data-run]", row))?.focus();
    }
    const stopBtn = ev.target.closest("[data-stop-run]");
    if (stopBtn) stopRun(stopBtn.dataset.stopRun);
    const run = ev.target.closest("[data-run]");
    if (run) runService(run.dataset.run);

    const edit = ev.target.closest("[data-addr-edit]");
    if (edit) {
      ui.addrEditing = edit.dataset.addrEdit; ui.addrError = "";
      ui.sig = {}; render();
      const inp = $(`[data-addr-form="${CSS.escape(ui.addrEditing)}"] input`);
      if (inp) { inp.focus(); inp.select(); }
    }
    if (ev.target.closest("[data-addr-cancel]")) { ui.addrEditing = null; ui.addrError = ""; ui.sig = {}; render(); }
    if (ev.target.closest("[data-addr-reset]")) saveAddress(ui.addrEditing, "");
  });
  document.addEventListener("submit", (ev) => {
    const form = ev.target.closest("[data-addr-form]");
    if (!form) return;
    ev.preventDefault();
    saveAddress(form.dataset.addrForm, form.elements.ip.value);
  });
  document.addEventListener("input", (ev) => {
    const inp = ev.target.closest("input[data-arg]");
    if (inp) (ui.tryValues[inp.closest(".svc").dataset.key] ||= [])[+inp.dataset.arg] = inp.value;
  });
  document.addEventListener("keydown", (ev) => {
    const inp = ev.target.closest("input[data-arg]");
    if (inp && ev.key === "Enter") runService(inp.closest(".svc").dataset.key);
  });

  $("#svc-filter").addEventListener("input", (ev) => { ui.svcFilter = ev.target.value; renderServices(); });
  $("#svc-types").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-type]");
    if (b) { ui.svcType = b.dataset.type; renderServices(); }
  });

  const rescan = async () => {
    ui.freezeDismissed = false; ui.sig = {};
    await post("/api/rescan").catch(() => {});
    ui.data = await getJSON("/api/state").catch(() => ui.data);
    if (ui.data) render();
  };
  $("#rescan").addEventListener("click", rescan);
  $("#freeze-rescan").addEventListener("click", rescan);
  const lt = $("#last-tweet");   // remember whether the developer folded it
  try { if (localStorage.getItem("ide.lastTweetOpen") === "0") lt.open = false; } catch (e) { /* storage blocked */ }
  lt.addEventListener("toggle", () => { try { localStorage.setItem("ide.lastTweetOpen", lt.open ? "1" : "0"); } catch (e) { /* ignore */ } });
  $("#freeze-cancel").addEventListener("click", async () => {
    await post("/api/rescan/cancel").catch(() => {});
    ui.sig = {};
    ui.data = await getJSON("/api/state").catch(() => ui.data);
    if (ui.data) render();
  });
  $("#freeze-continue").addEventListener("click", () => { ui.freezeDismissed = true; $("#freeze").classList.add("hidden"); });
  $("#console-source").addEventListener("change", (ev) => {
    ui.consoleFilter = ev.target.value;
    $$("#console .log").forEach((r) => { r.hidden = Boolean(ui.consoleFilter) && r.dataset.source !== ui.consoleFilter; });
  });
  $("#runs-clear").addEventListener("click", async () => {
    await post("/api/runs/clear").catch(() => {});
    ui.runsSig = null;
    ui.data = await getJSON("/api/state").catch(() => ui.data);
    if (ui.data) render();
  });
  $("#console-clear").addEventListener("click", () => { $("#console").innerHTML = ""; });
}

$$("[data-icon]").forEach((el) => el.insertAdjacentHTML("afterbegin", icon(el.dataset.icon)));
bind();
switchTab(location.hash.slice(1) || "things");
pollState();
pollEvents();
