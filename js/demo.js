// demo.js - simulated packs (port of DemoWorld in bms_worker.py) plus a byte-level
// JBD BMS emulator, so demo packs run through the real JbdProtocol code
// (framing, checksums, factory mode, read-back verified writes, MOS reset).
import { JbdProtocol, JBD_ERROR_COUNTERS, toU16 } from "./protocol.js";
export const SCENARIO_BANK = "bank", SCENARIO_CHARGING = "charging";

// 15s Li-ion, 47.7 Ah, like a Natrix pack
const OCV = [[0.0, 3.0], [0.05, 3.3], [0.1, 3.45], [0.2, 3.55], [0.4, 3.62], [0.5, 3.67],
  [0.6, 3.75], [0.8, 3.92], [0.9, 4.03], [1.0, 4.15]];

export function ocv(s) {
  s = Math.max(0, Math.min(1, s));
  for (let k = 0; k + 1 < OCV.length; k++) {
    const [s0, v0] = OCV[k], [s1, v1] = OCV[k + 1];
    if (s <= s1) return v0 + ((v1 - v0) * (s - s0)) / (s1 - s0);
  }
  return OCV[OCV.length - 1][1];
}

// small deterministic PRNG so every demo pack keeps its own character
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const r2 = (x, n = 2) => Math.round(x * 10 ** n) / 10 ** n;

export class DemoPackSim {
  static CELLS = 15;
  static CAP = 47.7;
  constructor(idx) {
    const rnd = mulberry32(idx * 7919 + 1);
    this.idx = idx;
    this.offsets = Array.from({ length: DemoPackSim.CELLS }, () => -0.008 + rnd() * 0.016);
    this.r_cell = 0.002 * (1 + 0.05 * idx); // ohm per cell (internal)
    // wiring/fuse/connector resistance outside the BMS; pack 3 has a corroded one
    this.r_conn = 0.012 * (idx === 2 ? 4 : 1);
    this.temp0 = 19.5 + idx * 0.8;
    this.soc = 0.8;
    this.current = 0;
    this.mos_on = true;
    this.mosLock = false;
    this.cv_since = null;
    this.done = false;
    const P = { 0x18: 3381, 0x19: 3281, 0x1a: 2631, 0x1b: 2681, 0x1c: 3481, 0x1d: 3381, 0x1e: 2531, 0x1f: 2631,
      0x28: 4635, 0x29: -10500, 0x24: 4250, 0x25: 4150, 0x26: 2800, 0x27: 2820,
      0x20: 6375, 0x21: 6225, 0x22: 4200, 0x23: 4230, 0x2a: 3900, 0x2b: 15, 0x12: 4150, 0x13: 3000,
      0x10: 4770, 0x11: 3816 };
    this.params = Object.fromEntries(Object.entries(P).map(([k, v]) => [k, toU16(v)]));
    this.errCounts = JBD_ERROR_COUNTERS.map(() => 0);
    this.errCounts[2] = idx === 1 ? 2 : 0; // pack 2 once tripped discharge overcurrent
  }
  cells() {
    const base = ocv(this.soc) + this.current * this.r_cell;
    return this.offsets.map((o) => r2(base + o, 3));
  }
  data(tSim) {
    const cells = this.cells(), vmax = Math.max(...cells);
    const i = this.current ? r2(this.current + (Math.random() - 0.5) * 0.1) : 0;
    const heat = Math.abs(this.current) * 0.12;
    return {
      voltage: r2(cells.reduce((a, b) => a + b, 0)), current: i, soc: Math.round(this.soc * 100),
      remaining_ah: r2(DemoPackSim.CAP * this.soc), nominal_ah: DemoPackSim.CAP, cycles: 12 + this.idx, cells,
      temps: [0, 1, 2].map((k) => r2(this.temp0 + heat + k * 0.4 + Math.sin(tSim / 900) * 0.5, 1)),
      charge_fet: true, discharge_fet: this.mos_on && !this.mosLock,
      balancing: cells.map((v, k) => (v > 3.9 && v > vmax - 0.004 ? k + 1 : 0)).filter(Boolean),
      alarms: this.mosLock ? ["software MOS lock"] : [],
    };
  }
}

export class DemoWorld {
  static ACCEL = 10; // simulated seconds per real second
  constructor() { this.scenario = SCENARIO_BANK; this.packs = new Map(); this.tSim = 0; this.tLast = null; }
  pack(idx) {
    if (!this.packs.has(idx)) { const p = new DemoPackSim(idx); this.packs.set(idx, p); this.initState(p); }
    return this.packs.get(idx);
  }
  initState(p) {
    p.soc = this.scenario === SCENARIO_BANK ? 0.86 : [0.32, 0.61, 0.9, 0.47, 0.75][p.idx % 5];
    p.current = 0; p.cv_since = null; p.done = false;
  }
  setScenario(s) {
    if (s !== this.scenario) { this.scenario = s; for (const p of this.packs.values()) this.initState(p); }
  }
  step(now = Date.now()) {
    if (this.tLast == null) this.tLast = now;
    const dts = (Math.max(0, now - this.tLast) / 1000) * DemoWorld.ACCEL;
    this.tLast = now;
    if (!dts) return;
    this.tSim += dts;
    const packs = [...this.packs.values()];
    if (this.scenario === SCENARIO_BANK) {
      const load = -(22 + 14 * Math.sin(this.tSim / 700)); // A, discharging
      const live = packs.filter((p) => p.mos_on && !p.mosLock);
      // parallel bus: one bus voltage V; pack current I = (V - E) / R
      if (live.length) {
        const er = live.map((p) => [DemoPackSim.CELLS * ocv(p.soc), DemoPackSim.CELLS * p.r_cell + p.r_conn]);
        const vBus = (load + er.reduce((a, [e, r]) => a + e / r, 0)) / er.reduce((a, [, r]) => a + 1 / r, 0);
        live.forEach((p, k) => { p.current = (vBus - er[k][0]) / er[k][1]; });
      }
      for (const p of packs) if (!live.includes(p)) p.current = 0;
    } else {
      for (const p of packs) {
        if (p.done) p.current = 0;
        else if (p.cv_since == null) {
          p.current = 9.5; // CC 0.2C
          if (Math.max(...p.cells()) >= 4.15) p.cv_since = this.tSim;
        } else {
          p.current = 9.5 * Math.exp(-(this.tSim - p.cv_since) / 1500);
          if (p.current < 0.8) { p.done = true; p.current = 0; }
        }
      }
    }
    for (const p of packs) p.soc = Math.max(0.01, Math.min(1, p.soc + (p.current * dts) / 3600 / DemoPackSim.CAP));
  }
}

// ---------------------------------------------------------------------------
// Byte-level JBD emulator
// ---------------------------------------------------------------------------
export function jbdResponse(cmd, payload, status = 0) {
  const body = [status, payload.length, ...payload], c = JbdProtocol.checksum(body);
  return Uint8Array.of(0xdd, cmd, ...body, c >> 8, c & 0xff, 0x77);
}

export function encodeBasic(d, ntcRaw = null) {
  const out = [];
  const w = (n) => { const b = toU16(Math.round(n)); out.push(b[0], b[1]); };
  w(d.voltage * 100); w(d.current * 100); w(d.remaining_ah * 100); w(d.nominal_ah * 100);
  w(d.cycles); w(((2025 - 2000) << 9) | (3 << 5) | 14);
  let bal = 0;
  for (const c of d.balancing) bal |= 1 << (c - 1);
  w(bal & 0xffff); w((bal >>> 16) & 0xffff);
  w(d.alarms.includes("software MOS lock") ? 1 << 12 : 0);
  out.push(0x23, Math.round(d.soc), (d.charge_fet ? 1 : 0) | (d.discharge_fet ? 2 : 0), d.cells.length, d.temps.length);
  for (const t of ntcRaw || d.temps) w(t * 10 + 2731);
  return Uint8Array.from(out);
}

export function encodeCells(cells) {
  const out = [];
  for (const c of cells) { const b = toU16(Math.round(c * 1000)); out.push(b[0], b[1]); }
  return Uint8Array.from(out);
}

/** Behaves like the BLE characteristic pair of a JBD dongle. */
export class FakeJbdDevice {
  constructor(world, idx, { latency = 25, chunk = 20, onWrite = null } = {}) {
    Object.assign(this, { world, idx, latency, chunk, onWrite });
    this.notify = () => {};
    this.factory = false;
    this.pending = {};
    this.connected = true;
    this.dropNext = 0; // test hook: ignore the next N requests
  }
  get sim() { return this.world.pack(this.idx); }
  send(frame) {
    setTimeout(() => {
      if (!this.connected) return;
      for (let i = 0; i < frame.length; i += this.chunk) this.notify(frame.slice(i, i + this.chunk));
    }, this.latency);
  }
  async write(req) {
    if (!this.connected) throw new Error("GATT Server is disconnected");
    this.onWrite?.(req);
    if (this.dropNext > 0) { this.dropNext--; return; }
    if (req[0] !== 0xdd || req[req.length - 1] !== 0x77) return;
    const op = req[1], reg = req[2], len = req[3], data = req.slice(4, 4 + len);
    const chk = (req[4 + len] << 8) | req[5 + len];
    if (chk !== JbdProtocol.checksum(req.slice(2, 4 + len))) return;
    const sim = this.sim;
    if (op === 0xa5) { // read
      if (reg === 0x03) {
        this.world.step();
        return this.send(jbdResponse(0x03, encodeBasic(sim.data(this.world.tSim))));
      }
      if (reg === 0x04) return this.send(jbdResponse(0x04, encodeCells(sim.cells())));
      if (!this.factory) return this.send(jbdResponse(reg, [], 0x80));
      if (reg === 0xaa) return this.send(jbdResponse(0xaa, sim.errCounts.flatMap((n) => [...toU16(n)])));
      const v = this.pending[reg] ?? sim.params[reg];
      return this.send(v ? jbdResponse(reg, v) : jbdResponse(reg, [], 0x80));
    }
    if (op === 0x5a) { // write
      if (reg === 0x00) { this.factory = data[0] === 0x56 && data[1] === 0x78; this.pending = {}; return this.send(jbdResponse(0x00, [])); }
      if (reg === 0x01) {
        if (data[0] === 0x28 && data[1] === 0x28) Object.assign(sim.params, this.pending);
        this.pending = {}; this.factory = false;
        return this.send(jbdResponse(0x01, []));
      }
      if (reg === 0xe1) {
        const off = data[1];
        sim.mos_on = !(off & 0x02);
        if (off === 0) sim.mosLock = false;
        return this.send(jbdResponse(0xe1, []));
      }
      if (!this.factory || !(reg in sim.params)) return this.send(jbdResponse(reg, [], 0x80));
      this.pending[reg] = Uint8Array.from(data);
      return this.send(jbdResponse(reg, []));
    }
  }
}

