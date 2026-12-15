// model.js - pack model, bank / charging analysis. Port of bms_views.py (no drawing here).
import { power } from "./protocol.js";

// Series colours identify packs (fixed slot per pack, never by rank);
// status colours mean state only and always come with a text label.
export const COLORS = {
  bg: "#12161c", panel: "#1b212b", grid: "#2a3240", text: "#e6e9ef", muted: "#9aa3b2",
  good: "#0aac23", warn: "#fbb315", serious: "#f18a59", crit: "#dc3c3d",
};
export const SERIES = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#9887ef", "#eb6263"];
export const LEVEL_COLOR = { good: COLORS.good, warn: COLORS.warn, crit: COLORS.crit, info: COLORS.text, muted: COLORS.muted };

export const fmt = (v, unit = "", p = 2) => (v == null || Number.isNaN(v) ? "–" : `${v.toFixed(p)}${unit}`);

export function socLevel(soc) {
  if (soc == null) return "muted";
  return soc > 50 ? "good" : soc > 20 ? "warn" : "crit";
}

export function fmtDuration(hours) {
  if (hours == null || hours < 0 || !Number.isFinite(hours)) return "–";
  const m = Math.round(hours * 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min` : `${m} min`;
}

export class History {
  constructor(maxlen = 43200) { // 24 h at 2 s
    this.maxlen = maxlen;
    this.clear();
  }
  add(d, t = Date.now()) {
    this.rows.push({ t, v: d.voltage, i: d.current, soc: d.soc, temps: d.temps.slice(), d });
    if (this.rows.length > this.maxlen) this.rows.splice(0, this.rows.length - this.maxlen);
  }
  clear() { this.rows = []; }
  get length() { return this.rows.length; }
}

/** Detects 'charging finished': was charging, current tapered off, SOC high. */
export class ChargeTracker {
  constructor() { this.charging = false; this.fullAt = null; }
  static taper(d) { return Math.max(0.5, 0.03 * (d.nominal_ah || 0)); }
  /** Returns true exactly once when the pack becomes full. */
  update(d, now) {
    const cur = d.current || 0, tp = ChargeTracker.taper(d);
    if (cur > tp) { this.charging = true; this.fullAt = null; }
    else if (cur < -tp) { this.charging = false; this.fullAt = null; }
    else if (this.charging && (d.soc || 0) >= 95) {
      this.charging = false; this.fullAt = now;
      return true;
    }
    return false;
  }
}

export class Pack {
  constructor({ id, name, deviceId = null, deviceName = "", protocol = null, slot = 0, demo = null }) {
    Object.assign(this, { id, name, deviceId, deviceName, protocol, slot, demo });
    this.data = null;
    this.hist = new History();
    this.errCounts = null;
    this.status = "not connected";
    this.link = "off"; // off | connecting | online
    this.protoName = "";
    this.lastUpdate = null;
    this.charge = new ChargeTracker();
    this.needsPick = false; // browser lost permission: user must pick the device again
  }
  get color() { return SERIES[this.slot % SERIES.length]; }
  get address() { return this.demo != null ? `demo ${this.demo + 1}` : this.deviceName || this.deviceId || "?"; }
  online(now, interval) {
    return this.link === "online" && this.data != null && this.lastUpdate != null &&
      (now - this.lastUpdate) / 1000 < Math.max(15, 4 * interval);
  }
  toJSON() {
    const { id, name, deviceId, deviceName, protocol, slot, demo } = this;
    return { id, name, deviceId, deviceName, protocol, slot, demo };
  }
}

/** -> [short label, level] for cards and tabs. */
export function packState(p, now, interval) {
  if (p.link === "off") return [p.needsPick ? "tap Connect to pick it again" : "not connected", "muted"];
  if (!p.online(now, interval)) return [p.link === "connecting" ? "connecting…" : "no data", "warn"];
  const d = p.data;
  if (d.alarms.length) return ["FAULT: " + d.alarms.join(", "), "crit"];
  if (d.discharge_fet === false) return ["FAULT: discharge MOS off", "crit"];
  if (d.charge_fet === false) return ["WARNING: charge MOS off", "warn"];
  const cur = d.current || 0, tp = ChargeTracker.taper(d);
  if (cur > tp) return [(d.soc || 0) >= 90 ? "charging (topping off)" : "charging", "good"];
  if (p.charge.fullAt != null) return ["FULL ✓", "good"];
  if (cur < -tp) return ["discharging", "info"];
  return ["idle", "info"];
}

export function timeToFull(d) {
  const cur = d.current || 0;
  if (cur <= ChargeTracker.taper(d) || !d.nominal_ah || d.remaining_ah == null) return null;
  return Math.max(0, d.nominal_ah - d.remaining_ah) / cur;
}

/** Packs in parallel are recognised by a shared discharge load: load share,
 *  its alerts and the voltage-spread alert only apply then (on a charging
 *  table the packs charge individually and sit at different voltages). */
export const SHARED_LOAD_A = 2;

export function summarize(packs, now, interval, limitV) {
  const on = packs.filter((p) => p.online(now, interval));
  const s = {
    online: on, total_i: 0, total_p: 0, rem_ah: 0, cap_ah: 0, soc: null,
    v_spread: null, v_min: null, v_max: null, shares: [], alerts: [], parallel: false,
  };
  for (const p of on) {
    const d = p.data;
    s.total_i += d.current || 0;
    s.total_p += power(d) || 0;
    s.rem_ah += d.remaining_ah || 0;
    s.cap_ah += d.nominal_ah || 0;
  }
  if (s.cap_ah) s.soc = (100 * s.rem_ah) / s.cap_ah;
  const volts = on.filter((p) => p.data.voltage != null);
  if (volts.length >= 2) {
    s.v_min = volts.reduce((a, b) => (b.data.voltage < a.data.voltage ? b : a));
    s.v_max = volts.reduce((a, b) => (b.data.voltage > a.data.voltage ? b : a));
    s.v_spread = s.v_max.data.voltage - s.v_min.data.voltage;
  }
  // load sharing: expected share proportional to capacity of packs with output on
  const sharing = on.filter((p) => p.data.discharge_fet !== false);
  const cap = sharing.reduce((a, p) => a + (p.data.nominal_ah || 0), 0);
  s.parallel = sharing.length >= 2 && s.total_i < -SHARED_LOAD_A && cap > 0;
  if (s.parallel) {
    for (const p of sharing) s.shares.push([p, (p.data.current || 0) / s.total_i, (p.data.nominal_ah || 0) / cap]);
  }
  for (const p of packs) {
    const [label, level] = packState(p, now, interval);
    const plain = label.includes(": ") ? label.split(": ").slice(1).join(": ") : label;
    if (level === "crit") {
      const extra = s.parallel && label.includes("discharge MOS") ? " – the other packs carry its load" : "";
      s.alerts.push(["crit", `${p.name}: ${plain}${extra}`, `crit:${p.id}:${plain}`]);
    } else if (level === "warn" && p.online(now, interval)) {
      s.alerts.push(["warn", `${p.name}: ${plain}`, `warn:${p.id}:${plain}`]);
    } else if (p.link !== "off" && !p.online(now, interval) && p.lastUpdate != null) { // had data, lost it
      s.alerts.push(["warn", `${p.name}: no data (out of range?)`, `off:${p.id}`]);
    }
  }
  if (s.parallel) {
    for (const [p, act, exp] of s.shares) {
      if (exp && Math.abs(act - exp) > 0.25 * exp) {
        s.alerts.push(["warn", `${p.name} carries ${(act * 100).toFixed(0)} % of the current ` +
          `(expected ${(exp * 100).toFixed(0)} %) – check its fuse and connectors`, `share:${p.id}`]);
      }
    }
    if (s.v_spread != null && s.v_spread > limitV) {
      s.alerts.push(["warn", `Pack voltages differ by ${s.v_spread.toFixed(2)} V while in parallel – a pack may be disconnected`, "spread"]);
    }
  }
  return s;
}

/** -> [value, level, sub] for the parallel-check tile. */
export function parallelCheck(s, limitV) {
  if (s.v_spread == null) return ["–", "muted", "needs 2+ packs online"];
  if (s.v_spread <= limitV) return [`Δ ${s.v_spread.toFixed(2)} V`, "good", `✓ OK to connect in parallel (≤ ${limitV} V)`];
  return [`Δ ${s.v_spread.toFixed(2)} V`, "crit",
    `✗ Do NOT connect: ${s.v_max.name} ${s.v_max.data.voltage.toFixed(2)} V vs ${s.v_min.name} ${s.v_min.data.voltage.toFixed(2)} V`];
}

export function historyText(errCounts) {
  if (errCounts == null) return "– (tap Errors)";
  const hits = errCounts.filter(([, n]) => n).map(([name, n]) => `${n}× ${name}`);
  return hits.length ? hits.join(", ") : "no events recorded";
}

/** CSV for one pack's history (same columns as bms_ble CsvLog). */
export function packCsv(p) {
  const rows = p.hist.rows;
  const nc = Math.max(0, ...rows.map((r) => r.d.cells.length));
  const nt = Math.max(0, ...rows.map((r) => r.d.temps.length));
  const head = ["time", "voltage", "current", "power", "soc", "remaining_ah", "cycles", "charge_fet", "discharge_fet", "alarms"];
  for (let i = 1; i <= nc; i++) head.push(`cell${i}`);
  for (let i = 1; i <= nt; i++) head.push(`temp${i}`);
  const cell = (v) => (v == null ? "" : typeof v === "boolean" ? (v ? "True" : "False") : String(v));
  const lines = [head.join(",")];
  for (const r of rows) {
    const d = r.d;
    const vals = [isoLocal(r.t), d.voltage, d.current, power(d)?.toFixed(3), d.soc, d.remaining_ah, d.cycles,
      d.charge_fet, d.discharge_fet, `"${d.alarms.join("|")}"`];
    for (let i = 0; i < nc; i++) vals.push(d.cells[i]);
    for (let i = 0; i < nt; i++) vals.push(d.temps[i]);
    lines.push(vals.map(cell).join(","));
  }
  return lines.join("\n") + "\n";
}

export function isoLocal(t) {
  const d = new Date(t), p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
