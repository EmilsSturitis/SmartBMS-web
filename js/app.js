// app.js - Smart BMS web app (Web Bluetooth). Port of bms_gui.py.
import { JBD_PARAMS, PARAM_BY_KEY, PARAM_GROUPS, planChanges, power } from "./protocol.js";
import {
  Pack, MODE_BANK, MODE_TABLE, SERIES, LEVEL_COLOR, fmt, fmtDuration, socLevel, packState, timeToFull,
  summarize, parallelCheck, historyText, packCsv, isoLocal,
} from "./model.js";
import { Connections, bluetoothAvailable, bluetoothState } from "./ble.js";
import { lineChart, cellBars, shareBars } from "./charts.js";

const APP_VERSION = "web-1.0";
const CFG_KEY = "smartbms.config.v1";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
const demoCount = params.has("demo") ? Math.max(1, Math.min(7, parseInt(params.get("demo"), 10) || 3)) : 0;
const persist = !demoCount; // ?demo=N is a throwaway session, like the desktop --demo

const cfg = Object.assign(
  { mode: MODE_BANK, interval: 2, limitV: 0.5, wake: false, notify: false, sound: true, packs: [] },
  persist ? loadCfg() : {},
);
if (params.get("mode") === MODE_TABLE || params.get("mode") === MODE_BANK) cfg.mode = params.get("mode");

let packs = persist
  ? cfg.packs.map((j) => new Pack(j))
  : Array.from({ length: demoCount }, (_, k) => new Pack({
    id: `demo${k}`, name: cfg.mode === MODE_BANK ? `UGV-${k + 1}` : `Pack ${k + 1}`, demo: k, slot: k,
  }));
let current = "overview";
let activeAlerts = new Set();
let dirty = true;

const conns = new Connections(onEvent);
conns.setDemoScenario(cfg.mode);

function loadCfg() {
  try { return JSON.parse(localStorage.getItem(CFG_KEY)) || {}; } catch { return {}; }
}
function save() {
  if (!persist) return;
  cfg.packs = packs.map((p) => p.toJSON());
  localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
}
const packById = (id) => packs.find((p) => p.id === id);
const freeSlot = () => { const used = new Set(packs.map((p) => p.slot)); let s = 0; while (used.has(s)) s++; return s; };
const newId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const nextName = () => {
  const base = cfg.mode === MODE_BANK ? "UGV-" : "Pack ";
  let n = packs.length + 1;
  while (packs.some((p) => p.name === base + n)) n++;
  return base + n;
};

// ---------------------------------------------------------------------------
// Events from the connection loops
// ---------------------------------------------------------------------------
function onEvent(kind, id, payload) {
  const p = packById(id);
  if (!p) return;
  const now = Date.now();
  if (kind === "status") p.status = payload;
  else if (kind === "connected") {
    p.link = "online"; p.protoName = payload.proto; p.needsPick = false;
    p.status = `connected [${p.protoName}]`;
    if (payload.name && p.demo == null && payload.name !== p.deviceName) { p.deviceName = payload.name; save(); }
  } else if (kind === "link_down") { if (p.link !== "off") p.link = "connecting"; }
  else if (kind === "disconnected") { if (!conns.isRunning(id)) p.link = "off"; }
  else if (kind === "fatal") { if (payload.needsPick) p.needsPick = true; }
  else if (kind === "data") {
    p.data = payload; p.lastUpdate = now;
    p.hist.add(payload, now);
    if (p.link !== "off") p.link = "online";
    if (p.charge.update(payload, now) && cfg.mode === MODE_TABLE) {
      alertUser(`✓  ${p.name} is fully charged`, "good", `full:${p.id}`);
    }
    const s = summarize(packs, cfg.mode, now, cfg.interval, cfg.limitV);
    checkAlerts(s);
  }
  dirty = true;
}

function checkAlerts(s) {
  const keys = new Set(s.alerts.map((a) => a[2]));
  const fresh = s.alerts.filter((a) => !activeAlerts.has(a[2]));
  activeAlerts = keys;
  if (noticeKey && !keys.has(noticeKey)) { $("notice").hidden = true; noticeKey = null; } // cause is gone
  if (fresh.length) {
    const [lv, txt, key] = fresh.sort((a, b) => (b[0] === "crit") - (a[0] === "crit"))[0];
    const faultShown = !$("notice").hidden && noticeLevel === "crit" && keys.has(noticeKey);
    if (lv === "crit" || !faultShown) alertUser((lv === "crit" ? "FAULT  " : "WARNING  ") + txt, lv, key);
    else beep(lv); // keep a fault that is still active on screen; the warning is in the alert list
  }
}

// ---------------------------------------------------------------------------
// Notices, sound, notifications, wake lock
// ---------------------------------------------------------------------------
let audioCtx = null;
document.addEventListener("pointerdown", () => {
  if (!audioCtx && window.AudioContext) { try { audioCtx = new AudioContext(); } catch { /* none */ } }
}, { once: true });

function beep(level) {
  if (!cfg.sound) return;
  try {
    if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(level === "crit" ? [300, 120, 300, 120, 300] : [200]);
    if (!audioCtx) return;
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = level === "good" ? 880 : level === "crit" ? 440 : 660;
    g.gain.setValueAtTime(0.15, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.5);
    o.connect(g).connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + 0.5);
  } catch { /* ignore */ }
}

let noticeKey = null, noticeLevel = null;
function showNotice(text, level = "info", key = null) {
  noticeKey = key; noticeLevel = level;
  $("noticeText").textContent = text;
  $("notice").className = `notice ${level}`;
  $("notice").hidden = false;
}
$("noticeClose").onclick = () => { $("notice").hidden = true; };

async function alertUser(text, level, tag) {
  showNotice(text, level, level === "good" ? null : tag);
  beep(level);
  if (cfg.notify && "Notification" in window && Notification.permission === "granted" && level !== "info") {
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      const opts = { body: text, tag, icon: "icons/icon-192.png", badge: "icons/icon-192.png" };
      if (reg) await reg.showNotification("Smart BMS", opts); else new Notification("Smart BMS", opts);
    } catch { /* ignore */ }
  }
}

let wakeLock = null;
async function applyWake() {
  try {
    if (cfg.wake && document.visibilityState === "visible" && "wakeLock" in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    } else if (!cfg.wake && wakeLock) {
      await wakeLock.release(); wakeLock = null;
    }
  } catch { wakeLock = null; }
}
document.addEventListener("visibilitychange", () => { applyWake(); dirty = true; });

// ---------------------------------------------------------------------------
// Connect / disconnect
// ---------------------------------------------------------------------------
function startPack(p) {
  p.link = "connecting"; p.status = "waiting to connect…"; p.needsPick = false;
  conns.connect(p, cfg.interval);
  dirty = true;
}

/** Must run inside a click handler: may open Chrome's device picker. */
async function connectPack(p) {
  if (p.demo != null) return startPack(p);
  if (!bluetoothAvailable()) return info("Bluetooth not available", btHelp());
  if (!conns.devices.has(p.deviceId)) {
    let dev;
    try { dev = await conns.pickDevice(false); } catch (e) {
      if (e.name !== "NotFoundError") info("Could not open the device list", esc(e.message));
      return;
    }
    const other = packs.find((q) => q !== p && q.deviceId === dev.id);
    if (other) return info("Already added", `<p>That device is already <b>${esc(other.name)}</b>.</p>`);
    p.deviceId = dev.id; p.deviceName = dev.name || p.deviceName;
    save();
  }
  startPack(p);
}

function disconnectPack(p) {
  conns.disconnect(p.id);
  p.link = "off"; p.status = "not connected";
  dirty = true;
}

async function connectAll() {
  await conns.rememberedDevices();
  const missing = [];
  for (const p of packs) {
    if (conns.isRunning(p.id)) continue;
    if (p.demo != null || conns.devices.has(p.deviceId)) startPack(p);
    else { p.needsPick = true; missing.push(p.name); }
  }
  if (missing.length) {
    showNotice(`Tap Connect on ${missing.join(", ")} to pick ${missing.length > 1 ? "them" : "it"} in the device list once`, "warn");
  }
  dirty = true;
}

function disconnectAll() { for (const p of packs) disconnectPack(p); }

// ---------------------------------------------------------------------------
// Dialog helpers
// ---------------------------------------------------------------------------
function box(title, html, { ok = "OK", cancel = "Cancel", danger = false } = {}) {
  const dlg = $("dlgBox");
  $("boxTitle").textContent = title;
  $("boxBody").innerHTML = html;
  $("boxOk").textContent = ok;
  $("boxOk").className = `btn ${danger ? "danger" : "primary"}`;
  $("boxCancel").hidden = cancel == null;
  $("boxCancel").textContent = cancel || "";
  dlg.returnValue = "";
  dlg.showModal();
  $("boxCancel").focus();
  // resolve on the button itself; the dialog's "close" event can arrive late,
  // and only matters for Escape / the back gesture (= cancel)
  return new Promise((resolve) => {
    const done = (v) => {
      $("boxOk").onclick = $("boxCancel").onclick = null;
      dlg.removeEventListener("close", onClose);
      if (dlg.open) dlg.close();
      resolve(v);
    };
    const onClose = () => done(false);
    $("boxOk").onclick = (e) => { e.preventDefault(); done(true); };
    $("boxCancel").onclick = (e) => { e.preventDefault(); done(false); };
    dlg.addEventListener("close", onClose);
  });
}
const info = (title, html) => box(title, html, { cancel: null });

function btHelp() {
  return `<p>This browser has no Web Bluetooth.</p><ul>
    <li><b>Android:</b> open this page in <b>Chrome</b> (not Firefox or Samsung Internet).</li>
    <li><b>Windows / macOS / ChromeOS:</b> use Chrome or Edge.</li>
    <li><b>Linux:</b> Chrome with <code>chrome://flags/#enable-experimental-web-platform-features</code> enabled.</li>
    <li><b>iPhone / iPad:</b> not supported (Safari has no Web Bluetooth).</li></ul>
    <p>The page must be opened over <b>https</b> (or localhost).</p><p>The demo works everywhere.</p>`;
}

function needOnline(p) {
  if (p.link !== "online") { info(p.name, `<p>${esc(p.name)} is not connected.</p>`); return false; }
  return true;
}

// ---------------------------------------------------------------------------
// Batteries
// ---------------------------------------------------------------------------
function addPack(fields) {
  const p = new Pack({ id: newId(), name: nextName(), slot: freeSlot(), ...fields });
  packs.push(p);
  save();
  renderTabs();
  renderBatteries();
  return p;
}

async function addDevice(showAll) {
  if (!bluetoothAvailable()) return info("Bluetooth not available", btHelp());
  let dev;
  try { dev = await conns.pickDevice(showAll); } catch (e) {
    if (e.name !== "NotFoundError") $("battNote").textContent = `Device list failed: ${e.message}`;
    return;
  }
  const dup = packs.find((p) => p.deviceId === dev.id);
  if (dup) { $("battNote").textContent = `${dev.name || "That device"} is already in the list as ${dup.name}.`; return; }
  const p = addPack({ deviceId: dev.id, deviceName: dev.name || "" });
  $("battNote").textContent = `Added ${p.name} (${dev.name || dev.id}). Rename it here if you like.`;
  startPack(p);
}

function addDemo() {
  const used = new Set(packs.filter((p) => p.demo != null).map((p) => p.demo));
  let k = 0; while (used.has(k)) k++;
  const p = addPack({ demo: k, name: `Demo ${k + 1}` });
  startPack(p);
}

function renderBatteries() {
  const list = $("battList");
  list.innerHTML = packs.length ? "" : `<p class="muted">No batteries yet.</p>`;
  packs.forEach((p, k) => {
    const row = document.createElement("div");
    row.className = "batt";
    row.innerHTML = `<span class="sw" style="background:${p.color}"></span>
      <input type="text" value="${esc(p.name)}" aria-label="Name" maxlength="24">
      <button type="button" class="btn small" data-a="conn">${conns.isRunning(p.id) ? "Disconnect" : "Connect"}</button>
      <div class="meta">
        <span class="dev">${esc(p.demo != null ? `simulated pack ${p.demo + 1}` : p.deviceName || p.deviceId)}</span>
        <select aria-label="Protocol" ${p.demo != null ? "disabled" : ""}>
          <option value="">auto</option><option value="jbd">JBD</option><option value="daly">Daly</option></select>
        <button type="button" class="btn small" data-a="up" ${k === 0 ? "disabled" : ""} aria-label="Move up">▲</button>
        <button type="button" class="btn small" data-a="down" ${k === packs.length - 1 ? "disabled" : ""} aria-label="Move down">▼</button>
        <button type="button" class="btn small" data-a="del">Remove</button>
      </div>`;
    row.querySelector("select").value = p.protocol || "";
    row.querySelector("input").onchange = (e) => {
      const v = e.target.value.trim();
      if (v) { p.name = v; save(); renderTabs(); dirty = true; } else e.target.value = p.name;
    };
    row.querySelector("select").onchange = (e) => {
      p.protocol = e.target.value || null; save();
      if (conns.isRunning(p.id)) startPack(p);
    };
    row.querySelector("[data-a=conn]").onclick = async () => {
      if (conns.isRunning(p.id)) disconnectPack(p); else await connectPack(p);
      renderBatteries();
    };
    row.querySelector("[data-a=up]").onclick = () => move(k, -1);
    row.querySelector("[data-a=down]").onclick = () => move(k, 1);
    row.querySelector("[data-a=del]").onclick = async () => {
      if (!(await box("Remove battery", `<p>Remove <b>${esc(p.name)}</b> from the list?</p>`, { ok: "Remove", danger: true }))) return;
      disconnectPack(p);
      packs = packs.filter((q) => q !== p);
      if (current === p.id) current = "overview";
      save(); renderTabs(); renderBatteries(); dirty = true;
      if (!$("dlgBatteries").open) $("dlgBatteries").showModal();
    };
    list.append(row);
  });
}

function move(k, step) {
  const j = k + step;
  if (j < 0 || j >= packs.length) return;
  [packs[k], packs[j]] = [packs[j], packs[k]];
  save(); renderTabs(); renderBatteries(); dirty = true;
}

// ---------------------------------------------------------------------------
// Pack actions
// ---------------------------------------------------------------------------
async function readErrors(p) {
  if (!needOnline(p)) return;
  p.status = "reading error history…"; dirty = true;
  try {
    const res = await conns.command(p.id, "errors");
    p.errCounts = res;
    if (res == null) { p.status = "error history not supported"; return info(`Error history – ${p.name}`, "<p>This BMS firmware does not report an error history (register 0xAA).</p>"); }
    p.status = "error history read";
    const active = p.data?.alarms?.length ? p.data.alarms.join(", ") : "none";
    info(`Error history – ${p.name}`,
      `<p>Active protection now: <b class="${p.data?.alarms?.length ? "lv-crit" : "lv-good"}">${esc(active)}</b></p>
       <table>${res.map(([n, c]) => `<tr><td>${esc(n)}</td><td class="${c ? "lv-warn" : ""}">${c}</td></tr>`).join("")}</table>`);
  } catch (e) {
    p.status = `errors failed: ${e.message}`;
    info(`Error history – ${p.name}`, `<p class="lv-crit">${esc(e.message)}</p>`);
  } finally { dirty = true; }
}

async function resetErrors(p) {
  if (!needOnline(p)) return;
  const active = p.data?.alarms?.length ? p.data.alarms.join(", ") : "none";
  const bank = cfg.mode === MODE_BANK
    ? "<p class='warnbox'>This pack is in the UGV bank: its output joins the parallel bus immediately.</p>" : "";
  const ok = await box(`Reset errors – ${p.name}`,
    `<p>Pack: <b>${esc(p.name)}</b> (${esc(p.address)})<br>Active protection: <b>${esc(active)}</b></p>
     <p>This switches charge <b>and</b> discharge MOS on and clears a software MOS lock.
     <b>The pack output will be live.</b></p>${bank}
     <p class="muted">Hardware protections (voltage, temperature, overcurrent, short circuit) can't be reset:
     they release when the cause is gone.</p>`, { ok: "Reset", danger: true });
  if (!ok) return;
  p.status = "sending reset…"; dirty = true;
  try {
    const acked = await conns.command(p.id, "reset");
    p.status = acked ? "reset acknowledged – MOS enabled" : "reset: no acknowledgement";
    if (!acked) info(`Reset errors – ${p.name}`, "<p>The BMS did not acknowledge the command.</p>");
    else showNotice(`${p.name}: reset acknowledged – MOS enabled`, "good");
  } catch (e) {
    p.status = `reset failed: ${e.message}`;
    info(`Reset errors – ${p.name}`, `<p class="lv-crit">${esc(e.message)}</p>`);
  } finally { dirty = true; }
}

// --- BMS settings dialog ---------------------------------------------------
const setState = { pack: null, raw: null, shown: {} };

function buildSettingsForm() {
  $("setGroups").innerHTML = PARAM_GROUPS.map(([g, keys]) => `<div><h3>${g}</h3>${keys.map((k) => {
    const p = PARAM_BY_KEY[k];
    return `<label class="field" data-key="${k}"><span>${esc(p.label)}</span>
      <input type="text" inputmode="decimal" data-key="${k}" autocomplete="off"><span class="unit">${p.unit}</span></label>`;
  }).join("")}</div>`).join("");
  $("setGroups").addEventListener("input", (e) => {
    const k = e.target.dataset.key;
    if (k) e.target.closest(".field").classList.toggle("changed", e.target.value.trim() !== setState.shown[k]);
  });
}
buildSettingsForm();

function setMsg(text, ok = true) {
  $("setMsg").textContent = text;
  $("setMsg").className = `small-text ${ok ? "muted" : "lv-crit"}`;
}

function loadSettings(raw, prefix = "") {
  setState.raw = raw;
  let missing = 0;
  for (const p of JBD_PARAMS) {
    const r = raw[p.reg];
    const txt = r == null ? "" : p.show(p.decode(r)).split(" ")[0];
    missing += r == null;
    const inp = $("setGroups").querySelector(`input[data-key="${p.key}"]`);
    inp.value = txt; inp.disabled = r == null;
    inp.closest(".field").classList.remove("changed");
    setState.shown[p.key] = txt;
  }
  setMsg(`${prefix}${prefix ? " Values re-read from BMS." : "Loaded from BMS."}${missing ? ` ${missing} value(s) not readable.` : ""}`);
  $("setApply").disabled = false;
}

async function reloadSettings() {
  const p = setState.pack;
  setMsg("Reading from BMS …");
  $("setApply").disabled = true;
  try { loadSettings(await conns.command(p.id, "params")); } catch (e) { setMsg(`Read failed: ${e.message}`, false); }
}

async function openSettings(p) {
  if (!needOnline(p)) return;
  if (p.protoName && !["JBD", "demo"].includes(p.protoName)) {
    return info("BMS settings", "<p>Reading and writing settings is only implemented for JBD / Xiaoxiang BMS.</p>");
  }
  setState.pack = p; setState.raw = null;
  $("setTitle").textContent = `BMS settings – ${p.name}`;
  for (const inp of $("setGroups").querySelectorAll("input")) { inp.value = ""; inp.closest(".field").classList.remove("changed"); }
  $("dlgSettings").showModal();
  await reloadSettings();
}

async function applySettings() {
  const p = setState.pack;
  if (!setState.raw) return;
  const edits = {};
  for (const inp of $("setGroups").querySelectorAll("input")) {
    const k = inp.dataset.key, txt = inp.value.trim().replace(",", ".");
    if (txt === setState.shown[k]) continue;
    const v = Number(txt);
    if (txt === "" || !Number.isFinite(v)) { setMsg(`'${inp.value}' is not a number (${PARAM_BY_KEY[k].label})`, false); inp.focus(); return; }
    edits[k] = v;
  }
  if (!Object.keys(edits).length) return setMsg("No changes.");
  const { changes, diffs, errors } = planChanges(setState.raw, edits);
  if (errors.length) {
    $("dlgSettings").close();
    await info("Refusing to write", `<ul>${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`);
    $("dlgSettings").showModal();
    return;
  }
  if (!changes.size) return setMsg("No changes.");
  const warn = diffs.some(([q]) => q.key === "chg_oc" || q.key === "dsg_oc")
    ? "<p class='warnbox'>Never set a current limit above what the BMS hardware and the wiring are rated for: the MOSFETs and wires can overheat.</p>" : "";
  $("dlgSettings").close();
  const ok = await box(`Write to ${p.name}?`,
    `<p>Pack: <b>${esc(p.name)}</b> (${esc(p.address)})</p>
     <table>${diffs.map(([q, o, n]) => `<tr><td>${esc(q.label)}</td><td>${esc(q.show(o))} → <b>${esc(q.show(n))}</b></td></tr>`).join("")}</table>
     ${warn}<p>Write and save these values to this BMS?</p>`, { ok: "Write", danger: true });
  $("dlgSettings").showModal();
  if (!ok) return;
  setMsg("Writing …");
  $("setApply").disabled = true;
  try {
    const raw = await conns.command(p.id, "write", changes);
    p.status = "settings written and saved";
    loadSettings(raw, "Written and saved.");
  } catch (e) {
    p.status = `write failed: ${e.message}`;
    setMsg(`${e.message}. Left factory mode WITHOUT saving.`, false);
    try { loadSettings(await conns.command(p.id, "params"), ""); setMsg(`${e.message}. Left factory mode WITHOUT saving. Values re-read.`, false); } catch { /* keep message */ }
  } finally { $("setApply").disabled = !setState.raw; dirty = true; }
}

// --- CSV -------------------------------------------------------------------
function download(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const safeName = (s) => s.replace(/[^\w.-]+/g, "_");
const stamp = () => isoLocal(Date.now()).replace(/[-:]/g, "").replace("T", "_");
function exportCsv(p) {
  if (!p.hist.length) return info("Export CSV", `<p>No readings for ${esc(p.name)} yet.</p>`);
  download(`bms_${safeName(p.name)}_${stamp()}.csv`, packCsv(p));
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderTabs() {
  const nav = $("tabs");
  const ids = ["overview", ...packs.map((p) => p.id)];
  if (nav.dataset.ids !== ids.join("|")) {
    nav.dataset.ids = ids.join("|");
    nav.innerHTML = "";
    for (const id of ids) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "tab"; b.dataset.id = id;
      b.onclick = () => select(id);
      nav.append(b);
    }
  }
  const now = Date.now();
  for (const b of nav.children) {
    const id = b.dataset.id, p = packById(id);
    b.classList.toggle("active", id === current);
    if (!p) { b.textContent = "Overview"; continue; }
    const [, level] = packState(p, now, cfg.interval);
    let mark = { crit: "✖", warn: "!", good: "✓" }[level] || "";
    if (mark === "✓" && p.charge.fullAt == null) mark = "";
    b.innerHTML = `<span class="dot" style="background:${p.color}"></span>${esc(p.name)}${mark ? ` <span class="mark ${level}">${mark}</span>` : ""}`;
  }
}

function select(id) {
  current = packById(id) ? id : "overview";
  $("viewOverview").hidden = current !== "overview";
  $("viewPack").hidden = current === "overview";
  window.scrollTo({ top: 0 });
  renderTabs();
  render();
}

const tile = (lab, val, level = "info", sub = "") =>
  `<div class="tile"><div class="lab">${esc(lab)}</div><div class="val lv-${level}">${esc(val)}</div>${sub ? `<div class="sub ${level !== "info" ? `lv-${level}` : ""}">${esc(sub)}</div>` : ""}</div>`;

function series(list, get) {
  return list.map((p) => ({ name: p.name, color: p.color, t: p.hist.rows.map((r) => r.t), y: p.hist.rows.map(get) }));
}

function renderOverview(now) {
  const s = summarize(packs, cfg.mode, now, cfg.interval, cfg.limitV);
  $("ovEmpty").hidden = packs.length > 0;
  $("ovBody").hidden = packs.length === 0;
  if (!packs.length) return;
  $("ovTitle").textContent = cfg.mode === MODE_BANK ? `UGV bank · ${packs.length} in parallel` : `Charging table · ${packs.length} packs`;
  $("ovCount").textContent = `${s.online.length}/${packs.length} online`;
  $("btnConnectAll").hidden = packs.every((p) => conns.isRunning(p.id));

  const [pv, plevel, psub] = parallelCheck(s, cfg.limitV);
  let tiles;
  if (cfg.mode === MODE_BANK) {
    const hours = s.total_i < -0.5 ? s.rem_ah / -s.total_i : null;
    tiles = [
      tile("Bank state of charge", fmt(s.soc, " %", 0), socLevel(s.soc), `${s.rem_ah.toFixed(1)} / ${s.cap_ah.toFixed(1)} Ah`),
      tile("Total current", `${s.total_i >= 0 ? "+" : ""}${s.total_i.toFixed(1)} A`, "info",
        s.total_i > 0.5 ? "charging" : s.total_i < -0.5 ? "discharging" : "idle"),
      tile("Total power", `${s.total_p >= 0 ? "+" : ""}${s.total_p.toFixed(0)} W`),
      tile("Runtime at this load", hours ? fmtDuration(hours) : "–"),
      tile("Pack voltage spread", pv, plevel, plevel === "good" ? "✓ packs balanced" : plevel === "crit" ? "✗ check fuses / connectors" : psub),
    ];
  } else {
    const charging = s.online.filter((p) => packState(p, now, cfg.interval)[0].startsWith("charging")).length;
    const full = s.online.filter((p) => p.charge.fullAt != null).length;
    const ttfs = s.online.map((p) => timeToFull(p.data)).filter((x) => x != null);
    tiles = [
      tile("Charging", `${charging} / ${packs.length}`),
      tile("Full", `${full} / ${packs.length}`, full ? "good" : "info"),
      tile("All full in", ttfs.length ? "≈ " + fmtDuration(Math.max(...ttfs)) : "–"),
      tile("Parallel check", pv, plevel, psub),
    ];
  }
  $("ovTiles").innerHTML = tiles.join("");

  const order = { crit: 0, warn: 1 };
  const alerts = [...s.alerts].sort((a, b) => (order[a[0]] ?? 2) - (order[b[0]] ?? 2));
  $("ovAlerts").innerHTML = alerts.length
    ? alerts.map(([lv, t]) => `<div class="alert ${lv}">${lv === "crit" ? "FAULT" : "WARNING"}&nbsp; ${esc(t)}</div>`).join("")
    : `<div class="alert ok">✓ no warnings</div>`;

  // cards: the card element persists (so taps are never lost), its content is refreshed
  const cards = $("ovCards");
  const ids = packs.map((p) => p.id).join("|");
  if (cards.dataset.ids !== ids) {
    cards.dataset.ids = ids;
    cards.innerHTML = "";
    for (const p of packs) {
      const c = document.createElement("div");
      c.className = "card"; c.dataset.id = p.id; c.tabIndex = 0;
      c.onclick = () => select(p.id);
      cards.append(c);
    }
  }
  for (const c of cards.children) {
    const p = packById(c.dataset.id), [label, level] = packState(p, now, cfg.interval), d = p.data;
    c.style.setProperty("--c", p.color);
    c.classList.toggle("crit", level === "crit");
    let html = `<div class="name">${esc(p.name)}</div><div class="state lv-${level}">${esc(label)}</div>`;
    if (!d || !p.online(now, cfg.interval)) {
      html += `<div class="addr">${esc(p.address)}</div><div class="addr">${esc(p.status)}</div>`;
    } else {
      const rows = [["Voltage", fmt(d.voltage, " V")], ["Current", fmt(d.current, " A")]];
      if (cfg.mode === MODE_BANK) {
        const sh = s.shares.find(([q]) => q === p);
        rows.push(["Share", sh ? `${(sh[1] * 100).toFixed(0)} %` : "–"]);
      } else {
        const ttf = timeToFull(d);
        rows.push(["Full in", p.charge.fullAt ? "done" : ttf == null ? "–" : (d.soc || 0) >= 99 ? "topping off" : fmtDuration(ttf)]);
      }
      rows.push(["Cells", d.cells.length ? `${Math.min(...d.cells).toFixed(3)}–${Math.max(...d.cells).toFixed(3)} V` : "–"]);
      rows.push(["T max", d.temps.length ? `${Math.max(...d.temps).toFixed(1)} °C` : "–"]);
      const socp = Math.max(0, Math.min(100, d.soc || 0));
      html += `<div class="soc">${fmt(d.soc, " %", 0)}</div>
        <div class="bar"><i style="width:${socp}%;background:${LEVEL_COLOR[socLevel(d.soc)]}"></i></div>
        ${rows.map(([k, v]) => `<div class="kv"><span>${k}</span><span>${esc(v)}</span></div>`).join("")}`;
    }
    c.innerHTML = html;
  }

  if (cfg.mode === MODE_BANK) {
    $("ovC1t").textContent = "Current per pack (A)";
    lineChart($("ovC1"), series(packs, (r) => r.i), { unit: "A", zero: true, legend: true });
    $("ovC2t").textContent = "Load share (bar = actual, | = expected by capacity)";
    shareBars($("ovC2"), s.shares.map(([p, a, e]) => ({ name: p.name, color: p.color, actual: a, expected: e })));
  } else {
    $("ovC1t").textContent = "State of charge (%)";
    lineChart($("ovC1"), series(packs, (r) => r.soc), { unit: "%", legend: true });
    $("ovC2t").textContent = "Charge current (A)";
    lineChart($("ovC2"), series(packs, (r) => r.i), { unit: "A", zero: true, legend: true });
  }
}

function renderPack(p, now) {
  const d = p.data, [label, level] = packState(p, now, cfg.interval);
  const running = conns.isRunning(p.id);
  $("pkSwatch").style.background = p.color;
  $("pkName").textContent = p.name;
  $("pkStatus").textContent = `${p.address} · ${p.status}`;
  $("pkConnect").textContent = running ? "Disconnect" : "Connect";
  $("pkConnect").className = `btn ${running ? "" : "primary"}`;
  $("pkFault").hidden = p.demo == null || !running;
  const jbdOk = !p.protoName || ["JBD", "demo"].includes(p.protoName);
  for (const id of ["pkErrors", "pkReset", "pkSettings"]) $(id).disabled = p.link !== "online" || !jbdOk;
  $("pkCsv").disabled = !p.hist.length;
  $("pkNoData").hidden = !!d;
  $("pkBody").hidden = !d;
  if (!d) { $("pkNoDataSub").textContent = p.status; return; }

  const soc = Math.max(0, Math.min(100, d.soc || 0));
  $("pkRing").style.setProperty("--p", soc);
  $("pkRing").style.setProperty("--rc", LEVEL_COLOR[socLevel(d.soc)]);
  $("pkSoc").textContent = fmt(d.soc, "%", 0);
  $("pkState").textContent = label;
  $("pkState").className = `lv-${level}`;
  const ttf = timeToFull(d);
  $("pkTiles").innerHTML = [
    tile("Voltage", fmt(d.voltage, " V")), tile("Current", fmt(d.current, " A")),
    tile("Power", fmt(power(d), " W", 0)),
    ttf == null ? tile("Capacity", `${fmt(d.remaining_ah, "", 1)} / ${fmt(d.nominal_ah, " Ah", 1)}`)
      : tile("Time to full", "≈ " + fmtDuration(ttf)),
  ].join("");
  const fet = (on) => (on == null ? ["–", "muted"] : on ? ["ON", "good"] : ["OFF", "crit"]);
  const [cf, cfl] = fet(d.charge_fet), [df, dfl] = fet(d.discharge_fet);
  const errHits = p.errCounts && p.errCounts.some(([, n]) => n);
  $("pkInfo").innerHTML = `
    <div><div class="lab">Charge MOS</div><div class="val lv-${cfl}">${cf}</div></div>
    <div><div class="lab">Discharge MOS</div><div class="val lv-${dfl}">${df}</div></div>
    <div><div class="lab">Cycles</div><div class="val">${d.cycles ?? "–"}</div></div>
    <div><div class="lab">Protocol</div><div class="val">${esc(p.protoName || "–")}${d.info.sw_version ? ` · fw ${esc(d.info.sw_version)}` : ""}</div></div>
    <div class="wide"><div class="lab">Temperatures</div><div class="val">${d.temps.map((t, i) => `T${i + 1} ${t.toFixed(1)} °C`).join("&nbsp;&nbsp; ") || "–"}</div></div>
    <div class="wide"><div class="lab">Protection now</div><div class="val ${d.alarms.length ? "lv-crit" : "lv-good"}">${esc(d.alarms.join(", ") || "none")}</div></div>
    <div class="wide"><div class="lab">Error history</div><div class="val ${errHits ? "lv-warn" : ""}">${esc(historyText(p.errCounts))}</div></div>`;

  if (d.cells.length) {
    const vmin = Math.min(...d.cells), vmax = Math.max(...d.cells), avg = d.cells.reduce((a, b) => a + b, 0) / d.cells.length;
    $("pkCellsT").textContent = `Cells (${d.cells.length})  ·  min ${vmin.toFixed(3)}  max ${vmax.toFixed(3)}  avg ${avg.toFixed(3)} V  ·  Δ ${((vmax - vmin) * 1000).toFixed(0)} mV` +
      (d.balancing.length ? "  ·  white outline = balancing" : "");
  } else $("pkCellsT").textContent = "Cells";
  cellBars($("pkCells"), d.cells, d.balancing, SERIES[0]);
  lineChart($("pkCV"), series([p], (r) => r.v), { unit: "V" });
  lineChart($("pkCI"), series([p], (r) => r.i), { unit: "A", zero: true });
  const nt = Math.max(0, ...p.hist.rows.map((r) => r.temps.length));
  const t = p.hist.rows.map((r) => r.t);
  lineChart($("pkCT"), Array.from({ length: nt }, (_, k) => ({
    name: `T${k + 1}`, color: SERIES[k % SERIES.length], t, y: p.hist.rows.map((r) => r.temps[k] ?? null),
  })), { unit: "°C", legend: true });
}

function render() {
  const now = Date.now();
  for (const b of $("modeSeg").children) b.setAttribute("aria-checked", String(b.dataset.mode === cfg.mode));
  renderTabs();
  if (current === "overview") renderOverview(now);
  else { const p = packById(current); if (p) renderPack(p, now); else select("overview"); }
  dirty = false;
}

// redraw at most ~4x a second, and every 3 s anyway (staleness changes state without data)
let lastFull = 0;
let ticks = 0;
function tick() {
  ticks++;
  const now = Date.now();
  if (document.visibilityState === "visible" && (dirty || now - lastFull > 3000)) { render(); lastFull = now; }
}
setInterval(tick, 250);
let resizeT;
window.addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => { dirty = true; }, 150); });

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
for (const b of $("modeSeg").children) {
  b.onclick = () => {
    if (cfg.mode === b.dataset.mode) return;
    cfg.mode = b.dataset.mode;
    conns.setDemoScenario(cfg.mode);
    activeAlerts.clear();
    save(); dirty = true;
  };
}

document.addEventListener("click", async (e) => {
  const a = e.target.closest("[data-action]")?.dataset.action;
  if (!a) return;
  if (a !== "add" && a !== "addAll" && a !== "demo") $("dlgMenu").close();
  if (a === "batteries") { renderBatteries(); $("battNote").textContent = ""; $("dlgBatteries").showModal(); }
  else if (a === "add") { if (!$("dlgBatteries").open) { renderBatteries(); $("dlgBatteries").showModal(); } await addDevice(false); }
  else if (a === "addAll") await addDevice(true);
  else if (a === "demo") { addDemo(); if (!$("dlgBatteries").open && packs.length > 1) { renderBatteries(); $("dlgBatteries").showModal(); } }
  else if (a === "connectAll") connectAll();
  else if (a === "disconnectAll") disconnectAll();
  else if (a === "csvAll") { let n = 0; for (const p of packs) if (p.hist.length) { download(`bms_${safeName(p.name)}_${stamp()}.csv`, packCsv(p)); n++; } if (!n) info("Export CSV", "<p>No readings yet.</p>"); }
  else if (a === "options") openOptions();
  else if (a === "help") showHelp();
  dirty = true;
});

$("btnMenu").onclick = () => $("dlgMenu").showModal();
$("btnConnectAll").onclick = () => connectAll();
$("pkConnect").onclick = () => { const p = packById(current); if (!p) return; conns.isRunning(p.id) ? disconnectPack(p) : connectPack(p); };
$("pkErrors").onclick = () => readErrors(packById(current));
$("pkReset").onclick = () => resetErrors(packById(current));
$("pkSettings").onclick = () => openSettings(packById(current));
$("pkCsv").onclick = () => exportCsv(packById(current));
$("pkFault").onclick = () => conns.demoFault(current);
$("setReload").onclick = () => reloadSettings();
$("setApply").onclick = () => applySettings();
$("dlgBatteries").addEventListener("close", () => { dirty = true; });

function openOptions() {
  $("optInterval").value = cfg.interval;
  $("optLimit").value = cfg.limitV;
  $("optWake").checked = cfg.wake;
  $("optNotify").checked = cfg.notify;
  $("optSound").checked = cfg.sound;
  $("dlgOptions").showModal();
}
$("optInterval").onchange = (e) => {
  const v = Number(e.target.value);
  if (v >= 1 && v <= 60) { cfg.interval = v; save(); for (const p of packs) if (conns.isRunning(p.id)) startPack(p); } else e.target.value = cfg.interval;
};
$("optLimit").onchange = (e) => { const v = Number(e.target.value); if (v > 0 && v <= 5) { cfg.limitV = v; save(); dirty = true; } else e.target.value = cfg.limitV; };
$("optWake").onchange = (e) => { cfg.wake = e.target.checked; save(); applyWake(); };
$("optSound").onchange = (e) => { cfg.sound = e.target.checked; save(); };
$("optNotify").onchange = async (e) => {
  if (e.target.checked && "Notification" in window && Notification.permission !== "granted") {
    const r = await Notification.requestPermission().catch(() => "denied");
    if (r !== "granted") { e.target.checked = false; showNotice("Notifications were not allowed for this site", "warn"); }
  }
  cfg.notify = e.target.checked; save();
};
$("optClear").onclick = () => { for (const p of packs) { p.hist.clear(); p.charge = new p.charge.constructor(); } dirty = true; showNotice("History cleared", "good"); };

function showHelp() {
  info("Help", `<p><b>Add your packs:</b> Menu → Batteries → <i>Add battery</i>, pick the BMS in Chrome's list
    (try <i>show all devices</i> if it isn't listed). Rename them (UGV-1, UGV-2…). Close the phone's BMS app first.</p>
    <p><b>Bank:</b> packs in parallel on the UGV – bank SOC, total current, runtime, load share and
    alarms when a pack faults, drops out or carries too little current.</p>
    <p><b>Charging:</b> packs charged individually – time to full, a notice when each is full, and the
    <b>parallel check</b>: whether the voltages are close enough to connect them together.</p>
    <p><b>Install:</b> Chrome menu → <i>Add to Home screen</i> / <i>Install app</i>. It then opens full screen and works offline.</p>
    <p class="muted">Polling stops when the screen is off. Turn on “Keep the screen on” in Options for unattended charging.</p>
    <p class="muted">Version ${APP_VERSION} · <a href="https://github.com/EmilsSturitis/SmartBMS-web" style="color:var(--accent)">source</a></p>`);
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function start() {
  const bt = await bluetoothState();
  if (bt !== "ok" && !demoCount) {
    $("banner").hidden = false;
    $("banner").innerHTML = bt === "unsupported"
      ? `No Web Bluetooth in this browser. Open it in <b>Chrome</b> (Android, Windows, macOS) – or <a href="?demo=3" style="color:inherit">try the demo</a>.`
      : "Bluetooth is turned off. Turn it on to connect to the packs.";
  }
  if (demoCount) {
    showNotice(`Demo: ${demoCount} simulated packs (nothing is saved)`, "info");
    for (const p of packs) startPack(p);
  } else {
    // reconnect packs this browser still has permission for (like the desktop app)
    const remembered = await conns.rememberedDevices();
    for (const p of packs) {
      if (p.demo != null) startPack(p);
      else if (remembered.some((d) => d.id === p.deviceId)) startPack(p);
      else p.needsPick = bluetoothAvailable();
    }
    if (packs.some((p) => p.needsPick)) showNotice("Tap Connect on each pack (or Connect all) to reconnect", "info");
  }
  applyWake();
  const view = parseInt(params.get("view"), 10); // ?view=N opens pack N (1-based)
  select(view > 0 && packs[view - 1] ? packs[view - 1].id : "overview");
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}
start();

// handles for tests / debugging in the console
window.smartbms = { conns, get packs() { return packs; }, cfg, select, render, get ticks() { return ticks; }, get lastFull() { return lastFull; }, get dirty() { return dirty; } };
