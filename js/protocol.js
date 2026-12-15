// protocol.js - JBD / Xiaoxiang and Daly smart BMS protocols.
// Port of bms_ble.py. Transport-agnostic: a "link" is any object with
//   write(Uint8Array) -> Promise
// and the owner feeds received notification bytes into protocol.onNotify().

export const uuid16 = (x) => `0000${x.toString(16).padStart(4, "0")}-0000-1000-8000-00805f9b34fb`;

// ---------------------------------------------------------------------------
// Byte helpers (big endian, like the BMS)
// ---------------------------------------------------------------------------
export const u16 = (d, i) => ((d[i] << 8) | d[i + 1]) >>> 0;
export const s16 = (d, i) => { const v = u16(d, i); return v & 0x8000 ? v - 0x10000 : v; };
export const toU16 = (n) => { const v = n < 0 ? n + 0x10000 : n; return Uint8Array.of((v >> 8) & 0xff, v & 0xff); };
export const hex = (b) => Array.from(b || [], (x) => x.toString(16).padStart(2, "0")).join(" ");
export const sameBytes = (a, b, n) => {
  if (!a || !b) return false;
  n = n ?? Math.max(a.length, b.length);
  if (a.length < n || b.length < n) return false;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
};
// Python's round(): half to even, so encoded values match the desktop app exactly
export function pyRound(x, digits = 0) {
  const m = 10 ** digits, y = x * m, r = Math.round(y);
  const exactHalf = Math.abs(y - Math.trunc(y)) === 0.5;
  return (exactHalf ? 2 * Math.round(y / 2) : r) / m;
}

export function emptyData() {
  return {
    voltage: null, current: null, soc: null, remaining_ah: null, nominal_ah: null,
    cycles: null, cells: [], temps: [], charge_fet: null, discharge_fet: null,
    balancing: [], alarms: [], info: {},
  };
}
export const power = (d) => (d && d.voltage != null && d.current != null ? d.voltage * d.current : null);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Protocol base: notification buffer -> frames -> request/response
// ---------------------------------------------------------------------------
export class Protocol {
  constructor({ raw = false, log = console.log } = {}) {
    this.buf = [];
    this.frames = [];
    this.waiter = null;
    this.raw = raw;
    this.log = log;
    this.aborted = false;
  }

  /** The link went down: fail the pending and all later requests at once. */
  abort() {
    this.aborted = true;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
  }

  onNotify(bytes) {
    if (this.raw) this.log(`  <- ${hex(bytes)}`);
    for (const b of bytes) this.buf.push(b);
    for (const f of this.extractFrames()) this.frames.push(f);
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
  }

  /** Send a request, collect up to `count` response frames for `cmd`. */
  async transact(link, request, cmd, count = 1, timeout = 2000) {
    if (this.aborted) throw new LinkLost();
    this.frames.length = 0;
    this.buf.length = 0;
    if (this.raw) this.log(`  -> ${hex(request)}`);
    await link.write(request);
    const got = [];
    const deadline = Date.now() + timeout;
    while (got.length < count) {
      while (this.frames.length && got.length < count) {
        const f = this.frames.shift();
        if (f[0] === cmd) got.push(f);
      }
      if (got.length >= count) break;
      if (this.aborted) throw new LinkLost();
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => {
        const t = setTimeout(() => { this.waiter = null; resolve(); }, remaining);
        this.waiter = () => { clearTimeout(t); resolve(); };
      });
      if (this.aborted) throw new LinkLost();
    }
    return got;
  }
}

// ---------------------------------------------------------------------------
// JBD / Xiaoxiang / Overkill Solar
// Request : DD A5 <cmd> 00 <chk_hi> <chk_lo> 77
// Response: DD <cmd> <status> <len> <data...> <chk_hi> <chk_lo> 77
// checksum = 0x10000 - sum(bytes between header and checksum)
// ---------------------------------------------------------------------------
export const JBD_PROTECTION_BITS = [
  "cell overvoltage", "cell undervoltage", "pack overvoltage",
  "pack undervoltage", "charge overtemp", "charge undertemp",
  "discharge overtemp", "discharge undertemp", "charge overcurrent",
  "discharge overcurrent", "short circuit", "front-end IC error",
  "software MOS lock",
];

// register 0xAA (factory mode): protection event counters, u16 each
export const JBD_ERROR_COUNTERS = [
  "short circuit", "charge overcurrent", "discharge overcurrent",
  "cell overvoltage", "cell undervoltage", "charge overtemp",
  "charge undertemp", "discharge overtemp", "discharge undertemp",
  "pack overvoltage", "pack undervoltage",
];

export const jbdDate = (v) =>
  `${2000 + (v >> 9)}-${String((v >> 5) & 0x0f).padStart(2, "0")}-${String(v & 0x1f).padStart(2, "0")}`;

// kind: temp = 0.1 K, mv = mV, v10 = 10 mV (shown in V), a10 = 10 mA (shown in A),
//       ah = 10 mAh (shown in Ah).  lo/hi = sanity bounds in shown units.
const UNIT = { temp: "°C", mv: "mV", v10: "V", a10: "A", ah: "Ah" };
const PREC = { temp: 1, mv: 0, v10: 2, a10: 2, ah: 2 };

export class Param {
  constructor(key, reg, label, kind, lo, hi) {
    Object.assign(this, { key, reg, label, kind, lo, hi });
  }
  get unit() { return UNIT[this.kind]; }
  get precision() { return PREC[this.kind]; }
  decode(raw) {
    const u = u16(raw, 0), s = s16(raw, 0);
    switch (this.kind) {
      case "temp": return pyRound((u - 2731) / 10, 1);
      case "mv": return u;
      case "v10": return u / 100;
      case "a10": return Math.abs(s) / 100;
      case "ah": return u / 100;
    }
  }
  encode(value, oldRaw = null) {
    let n;
    if (this.kind === "temp") n = pyRound(value * 10 + 2731);
    else if (this.kind === "mv") n = pyRound(value);
    else n = pyRound(value * 100);
    if (this.kind === "a10" && oldRaw && oldRaw[0] & 0x80) n = -n; // keep firmware's sign convention
    if (n < 0 ? n < -0x8000 : n > 0xffff) throw new RangeError(`${this.key}: ${value} ${this.unit} does not fit in the register`);
    return toU16(n);
  }
  show(value) {
    return value == null ? "-" : `${value.toFixed(this.precision)} ${this.unit}`;
  }
}

export const JBD_PARAMS = [
  new Param("chg_ot", 0x18, "charge over-temp", "temp", -20, 90),
  new Param("chg_ot_rel", 0x19, "charge over-temp release", "temp", -20, 90),
  new Param("chg_ut", 0x1a, "charge under-temp", "temp", -40, 40),
  new Param("chg_ut_rel", 0x1b, "charge under-temp release", "temp", -40, 40),
  new Param("dsg_ot", 0x1c, "discharge over-temp", "temp", -20, 100),
  new Param("dsg_ot_rel", 0x1d, "discharge over-temp release", "temp", -20, 100),
  new Param("dsg_ut", 0x1e, "discharge under-temp", "temp", -40, 40),
  new Param("dsg_ut_rel", 0x1f, "discharge under-temp release", "temp", -40, 40),
  new Param("chg_oc", 0x28, "max charge current", "a10", 0.5, 500),
  new Param("dsg_oc", 0x29, "max discharge current", "a10", 0.5, 500),
  new Param("cell_ov", 0x24, "cell over-voltage", "mv", 2000, 4500),
  new Param("cell_ov_rel", 0x25, "cell over-voltage release", "mv", 2000, 4500),
  new Param("cell_uv", 0x26, "cell under-voltage", "mv", 1500, 4000),
  new Param("cell_uv_rel", 0x27, "cell under-voltage release", "mv", 1500, 4000),
  new Param("pack_ov", 0x20, "pack over-voltage", "v10", 3, 150),
  new Param("pack_ov_rel", 0x21, "pack over-voltage release", "v10", 3, 150),
  new Param("pack_uv", 0x22, "pack under-voltage", "v10", 3, 150),
  new Param("pack_uv_rel", 0x23, "pack under-voltage release", "v10", 3, 150),
  new Param("bal_start", 0x2a, "balance start voltage", "mv", 2500, 4500),
  new Param("bal_delta", 0x2b, "balance trigger delta", "mv", 5, 500),
  new Param("cell_full", 0x12, "cell voltage at 100 %", "mv", 2500, 4500),
  new Param("cell_empty", 0x13, "cell voltage at 0 %", "mv", 1500, 4000),
  new Param("design_cap", 0x10, "design capacity", "ah", 0.1, 2000),
  new Param("cycle_cap", 0x11, "cycle capacity", "ah", 0.1, 2000),
];
export const PARAM_BY_KEY = Object.fromEntries(JBD_PARAMS.map((p) => [p.key, p]));

export const PARAM_GROUPS = [
  ["Temperature", ["chg_ot", "chg_ot_rel", "chg_ut", "chg_ut_rel", "dsg_ot", "dsg_ot_rel", "dsg_ut", "dsg_ut_rel"]],
  ["Current", ["chg_oc", "dsg_oc"]],
  ["Cell voltage", ["cell_ov", "cell_ov_rel", "cell_uv", "cell_uv_rel"]],
  ["Pack voltage", ["pack_ov", "pack_ov_rel", "pack_uv", "pack_uv_rel"]],
  ["Balance / SOC", ["bal_start", "bal_delta", "cell_full", "cell_empty"]],
  ["Capacity", ["design_cap", "cycle_cap"]],
];

// [a, b, message]: value[a] must be > value[b]
export const PARAM_RULES = [
  ["chg_ot", "chg_ot_rel", "charge over-temp must be above its release"],
  ["chg_ut_rel", "chg_ut", "charge under-temp release must be above the trigger"],
  ["dsg_ot", "dsg_ot_rel", "discharge over-temp must be above its release"],
  ["dsg_ut_rel", "dsg_ut", "discharge under-temp release must be above the trigger"],
  ["chg_ot", "chg_ut", "charge over-temp must be above charge under-temp"],
  ["dsg_ot", "dsg_ut", "discharge over-temp must be above discharge under-temp"],
  ["cell_ov", "cell_ov_rel", "cell over-voltage must be above its release"],
  ["cell_uv_rel", "cell_uv", "cell under-voltage release must be above the trigger"],
  ["cell_ov", "cell_uv", "cell over-voltage must be above cell under-voltage"],
  ["pack_ov", "pack_ov_rel", "pack over-voltage must be above its release"],
  ["pack_uv_rel", "pack_uv", "pack under-voltage release must be above the trigger"],
  ["pack_ov", "pack_uv", "pack over-voltage must be above pack under-voltage"],
  ["cell_full", "cell_empty", "100 % voltage must be above 0 % voltage"],
];

/**
 * rawByReg: {reg: Uint8Array | null}; edits: {key: number (shown units)}.
 * Returns {changes: Map(reg -> Uint8Array), diffs: [[param, old, new]], errors: [string]}.
 */
export function planChanges(rawByReg, edits) {
  const errors = [], diffs = [], changes = new Map(), values = {};
  for (const p of JBD_PARAMS) if (rawByReg[p.reg] != null) values[p.key] = p.decode(rawByReg[p.reg]);
  for (const [key, nv] of Object.entries(edits)) {
    const p = PARAM_BY_KEY[key];
    if (!p) { errors.push(`unknown parameter '${key}'`); continue; }
    if (rawByReg[p.reg] == null) { errors.push(`${key}: current value could not be read, refusing to write`); continue; }
    if (!Number.isFinite(nv) || !(p.lo <= nv && nv <= p.hi)) {
      errors.push(`${key}: ${nv} ${p.unit} outside allowed ${p.lo}..${p.hi} ${p.unit}`);
      continue;
    }
    let raw;
    try { raw = p.encode(nv, rawByReg[p.reg]); } catch (e) { errors.push(e.message); continue; }
    if (!sameBytes(raw, rawByReg[p.reg], 2)) {
      changes.set(p.reg, raw);
      diffs.push([p, values[key], p.decode(raw)]);
      values[key] = p.decode(raw);
    }
  }
  for (const [a, b, msg] of PARAM_RULES) {
    if (a in values && b in values && !(values[a] > values[b]) && (a in edits || b in edits)) {
      errors.push(`${msg} (${PARAM_BY_KEY[a].show(values[a])} vs ${PARAM_BY_KEY[b].show(values[b])})`);
    }
  }
  const dc = values.design_cap, cc = values.cycle_cap;
  if (dc && cc && cc > dc && ("design_cap" in edits || "cycle_cap" in edits)) {
    errors.push("cycle capacity must not exceed design capacity");
  }
  return { changes, diffs, errors };
}

export class JbdProtocol extends Protocol {
  static key = "jbd";
  static label = "JBD";
  static SERVICE = uuid16(0xff00);
  static NOTIFY = uuid16(0xff01);
  static WRITE = uuid16(0xff02);
  get name() { return "JBD"; }

  static checksum(bytes) {
    let s = 0;
    for (const b of bytes) s += b;
    return (0x10000 - s) & 0xffff;
  }
  static request(cmd) {
    const body = [cmd, 0x00], c = JbdProtocol.checksum(body);
    return Uint8Array.of(0xdd, 0xa5, ...body, c >> 8, c & 0xff, 0x77);
  }
  static writeRequest(reg, value) {
    const body = [reg, value.length, ...value], c = JbdProtocol.checksum(body);
    return Uint8Array.of(0xdd, 0x5a, ...body, c >> 8, c & 0xff, 0x77);
  }

  extractFrames() {
    const out = [], buf = this.buf;
    for (;;) {
      const start = buf.indexOf(0xdd);
      if (start < 0) { buf.length = 0; break; }
      buf.splice(0, start);
      if (buf.length < 4) break;
      const length = buf[3], total = 4 + length + 3;
      if (buf.length < total) break;
      const frame = buf.slice(0, total);
      const chk = (frame[4 + length] << 8) | frame[5 + length];
      if (frame[total - 1] === 0x77 && chk === JbdProtocol.checksum(frame.slice(2, 4 + length))) {
        if (frame[2] === 0x00) out.push([frame[1], Uint8Array.from(frame.slice(4, 4 + length))]);
        buf.splice(0, total);
      } else {
        buf.splice(0, 1); // resync
      }
    }
    return out;
  }

  static parseBasic(d, data) {
    data.voltage = u16(d, 0) / 100;
    data.current = s16(d, 2) / 100;
    data.remaining_ah = u16(d, 4) / 100;
    data.nominal_ah = u16(d, 6) / 100;
    data.cycles = u16(d, 8);
    data.info.manufactured = jbdDate(u16(d, 10));
    const bal = (u16(d, 12) | (u16(d, 14) << 16)) >>> 0;
    data.balancing = [];
    for (let i = 0; i < 32; i++) if (bal & (1 << i)) data.balancing.push(i + 1);
    const prot = u16(d, 16);
    data.alarms = [];
    for (let i = 0; i < 16; i++) {
      if (prot & (1 << i)) data.alarms.push(i < JBD_PROTECTION_BITS.length ? JBD_PROTECTION_BITS[i] : `protection bit ${i}`);
    }
    data.info.sw_version = `${d[18] >> 4}.${d[18] & 0x0f}`;
    data.soc = d[19];
    data.charge_fet = !!(d[20] & 0x01);
    data.discharge_fet = !!(d[20] & 0x02);
    data.info.cell_count = d[21];
    const ntc = d[22];
    data.temps = [];
    for (let i = 0; i < ntc; i++) {
      if (23 + 2 * i + 1 < d.length) data.temps.push(pyRound((u16(d, 23 + 2 * i) - 2731) / 10, 1));
    }
    return data;
  }

  static parseCells(d, data) {
    data.cells = [];
    for (let i = 0; i + 1 < d.length; i += 2) data.cells.push(u16(d, i) / 1000);
    return data;
  }

  async read(link) {
    const data = emptyData();
    let f = await this.transact(link, JbdProtocol.request(0x03), 0x03);
    if (!f.length) throw new TimeoutError("no response to JBD basic-info request (0x03)");
    JbdProtocol.parseBasic(f[0][1], data);
    f = await this.transact(link, JbdProtocol.request(0x04), 0x04);
    if (f.length) JbdProtocol.parseCells(f[0][1], data);
    return data;
  }

  async readBasic(link, tries = 3) {
    for (let k = 0; k < tries; k++) { // first request after subscribe can get lost
      const f = await this.transact(link, JbdProtocol.request(0x03), 0x03);
      if (f.length) return JbdProtocol.parseBasic(f[0][1], emptyData());
      await sleep(500);
    }
    return null;
  }

  /** Read EEPROM registers. Enters factory mode and ALWAYS leaves it again
   *  without saving (reg 0x01 = 0x0000), so nothing is changed. */
  async readRegisters(link, regs) {
    const out = {};
    await this.transact(link, JbdProtocol.writeRequest(0x00, [0x56, 0x78]), 0x00);
    try {
      for (const reg of regs) {
        const f = await this.transact(link, JbdProtocol.request(reg), reg);
        out[reg] = f.length ? f[0][1] : null;
      }
    } finally {
      await this.transact(link, JbdProtocol.writeRequest(0x01, [0x00, 0x00]), 0x01);
    }
    return out;
  }

  /** -> [[name, count], ...] or null if not supported. */
  async readErrorCounts(link) {
    const d = (await this.readRegisters(link, [0xaa]))[0xaa];
    if (d == null) return null;
    const out = [];
    for (let i = 0; i + 1 < d.length; i += 2) {
      const k = i / 2;
      out.push([k < JBD_ERROR_COUNTERS.length ? JBD_ERROR_COUNTERS[k] : `counter ${k + 1}`, u16(d, i)]);
    }
    return out;
  }

  /** MOSFET control (0xE1). Both true also releases the software MOS lock. */
  async setMos(link, charge = true, discharge = true) {
    const bits = (charge ? 0 : 0x01) | (discharge ? 0 : 0x02);
    const f = await this.transact(link, JbdProtocol.writeRequest(0xe1, [0x00, bits]), 0xe1);
    return f.length > 0;
  }

  async readParams(link) {
    return this.readRegisters(link, JBD_PARAMS.map((p) => p.reg));
  }

  /** Write Map(reg -> 2 bytes) in factory mode. Every write is read back; the
   *  BMS is told to SAVE only if all read-backs match, otherwise it leaves
   *  factory mode without saving. Throws on failure. */
  async writeRegisters(link, changes) {
    if (!(await this.transact(link, JbdProtocol.writeRequest(0x00, [0x56, 0x78]), 0x00)).length) {
      throw new Error("BMS did not enter factory mode; nothing written");
    }
    let save = false;
    try {
      for (const [reg, val] of changes) {
        if (!(await this.transact(link, JbdProtocol.writeRequest(reg, val), reg)).length) {
          throw new Error(`BMS rejected write to register 0x${reg.toString(16).toUpperCase().padStart(2, "0")}`);
        }
        const f = await this.transact(link, JbdProtocol.request(reg), reg);
        if (!f.length || !sameBytes(f[0][1], val, 2)) {
          throw new Error(`read-back mismatch at register 0x${reg.toString(16).toUpperCase().padStart(2, "0")}`);
        }
      }
      save = true;
    } finally {
      await this.transact(link, JbdProtocol.writeRequest(0x01, save ? [0x28, 0x28] : [0x00, 0x00]), 0x01);
    }
  }
}

// ---------------------------------------------------------------------------
// Daly (classic UART/BLE protocol, BLE dongle service FFF0)
// Request : A5 80 <cmd> 08 <8 x 00> <chk>      (0x80 = Bluetooth host addr)
// Response: A5 01 <cmd> 08 <8 data> <chk>      chk = sum(bytes[0:12]) & 0xFF
// ---------------------------------------------------------------------------
export const DALY_FAULT_BITS = [
  "cell volt high L1", "cell volt high L2", "cell volt low L1", "cell volt low L2",
  "pack volt high L1", "pack volt high L2", "pack volt low L1", "pack volt low L2",
  "charge temp high L1", "charge temp high L2", "charge temp low L1", "charge temp low L2",
  "discharge temp high L1", "discharge temp high L2", "discharge temp low L1", "discharge temp low L2",
  "charge overcurrent L1", "charge overcurrent L2", "discharge overcurrent L1", "discharge overcurrent L2",
  "SOC high L1", "SOC high L2", "SOC low L1", "SOC low L2",
  "cell volt diff L1", "cell volt diff L2", "temp diff L1", "temp diff L2",
];

const sum8 = (a, n) => { let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s & 0xff; };

export class DalyProtocol extends Protocol {
  static key = "daly";
  static label = "Daly";
  static SERVICE = uuid16(0xfff0);
  static NOTIFY = uuid16(0xfff1);
  static WRITE = uuid16(0xfff2);
  static HOST = 0x80;
  get name() { return "Daly"; }

  static request(cmd) {
    const b = [0xa5, DalyProtocol.HOST, cmd, 0x08, 0, 0, 0, 0, 0, 0, 0, 0];
    return Uint8Array.of(...b, sum8(b, 12));
  }

  extractFrames() {
    const out = [], buf = this.buf;
    for (;;) {
      const start = buf.indexOf(0xa5);
      if (start < 0) { buf.length = 0; break; }
      buf.splice(0, start);
      if (buf.length < 13) break;
      const frame = buf.slice(0, 13);
      if (frame[3] === 0x08 && sum8(frame, 12) === frame[12]) {
        if (frame[1] !== DalyProtocol.HOST) out.push([frame[2], Uint8Array.from(frame.slice(4, 12))]);
        buf.splice(0, 13);
      } else {
        buf.splice(0, 1);
      }
    }
    return out;
  }

  async read(link) {
    const data = emptyData();
    let f = await this.transact(link, DalyProtocol.request(0x90), 0x90);
    if (!f.length) throw new TimeoutError("no response to Daly SOC request (0x90)");
    let d = f[0][1];
    data.voltage = u16(d, 0) / 10;
    data.current = (u16(d, 4) - 30000) / 10;
    data.soc = u16(d, 6) / 10;

    f = await this.transact(link, DalyProtocol.request(0x93), 0x93);
    if (f.length) {
      d = f[0][1];
      data.info.state = { 0: "idle", 1: "charging", 2: "discharging" }[d[0]] ?? d[0];
      data.charge_fet = !!d[1];
      data.discharge_fet = !!d[2];
      data.remaining_ah = ((d[4] << 24) >>> 0 | (d[5] << 16) | (d[6] << 8) | d[7]) / 1000;
    }

    let nCells = 0, nTemps = 0;
    f = await this.transact(link, DalyProtocol.request(0x94), 0x94);
    if (f.length) {
      d = f[0][1];
      nCells = d[0]; nTemps = d[1];
      data.info.cell_count = nCells;
      data.cycles = u16(d, 5);
    }
    if (nCells) {
      const frames = await this.transact(link, DalyProtocol.request(0x95), 0x95, Math.ceil(nCells / 3));
      const cells = new Array(nCells).fill(null);
      for (const [, fd] of frames) {
        for (let i = 0; i < 3; i++) {
          const idx = (fd[0] - 1) * 3 + i;
          if (idx >= 0 && idx < nCells) cells[idx] = u16(fd, 1 + 2 * i) / 1000;
        }
      }
      data.cells = cells.filter((c) => c != null);
    }
    if (nTemps) {
      const frames = await this.transact(link, DalyProtocol.request(0x96), 0x96, Math.ceil(nTemps / 7));
      const temps = new Array(nTemps).fill(null);
      for (const [, fd] of frames) {
        for (let i = 0; i < 7; i++) {
          const idx = (fd[0] - 1) * 7 + i;
          if (idx >= 0 && idx < nTemps) temps[idx] = fd[1 + i] - 40;
        }
      }
      data.temps = temps.filter((t) => t != null);
    }
    f = await this.transact(link, DalyProtocol.request(0x97), 0x97);
    if (f.length) {
      const b = f[0][1], n = Math.min(48, nCells || 48);
      data.balancing = [];
      for (let i = 0; i < n; i++) if (b[i >> 3] & (1 << (i & 7))) data.balancing.push(i + 1);
    }
    f = await this.transact(link, DalyProtocol.request(0x98), 0x98);
    if (f.length) {
      d = f[0][1];
      data.alarms = [];
      DALY_FAULT_BITS.forEach((n, i) => { if (d[i >> 3] & (1 << (i & 7))) data.alarms.push(n); });
      if (d[4] || d[5] || d[6]) data.alarms.push(`other faults: ${hex(d.slice(4, 7))}`);
    }
    return data;
  }
}

export class LinkLost extends Error {
  constructor() { super("connection lost"); this.name = "LinkLost"; }
}

export class TimeoutError extends Error {
  constructor(msg) { super(msg); this.name = "TimeoutError"; }
}

export const PROTOCOLS = { jbd: JbdProtocol, daly: DalyProtocol };

export function guessType(name, uuids = []) {
  const u = uuids.map((x) => String(x).toLowerCase());
  const n = (name || "").toLowerCase();
  if (u.includes(JbdProtocol.SERVICE) || ["xiaoxiang", "jbd", "sp0", "sp1", "sp2"].some((p) => n.startsWith(p))) return "JBD?";
  if (u.includes(DalyProtocol.SERVICE) || ["dl-", "daly"].some((p) => n.startsWith(p))) return "Daly?";
  return "";
}
