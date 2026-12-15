// Browser test suite: JS port vs. Python vectors, emulator round trips, connection loop.
import {
  JbdProtocol, DalyProtocol, JBD_PARAMS, PARAM_BY_KEY, planChanges, hex, emptyData, TimeoutError,
} from "../js/protocol.js";
import { DemoWorld, FakeJbdDevice, jbdResponse } from "../js/demo.js";
import { Connections } from "../js/ble.js";
import { Pack, ChargeTracker, packState, summarize, parallelCheck, packCsv } from "../js/model.js";

const out = document.getElementById("out");
let pass = 0, fail = 0;
const log = (s) => { out.textContent += s + "\n"; };
function eq(a, b, msg) {
  const ja = JSON.stringify(a), jb = JSON.stringify(b);
  if (ja === jb) pass++; else { fail++; log(`FAIL ${msg}\n   got      ${ja}\n   expected ${jb}`); }
}
const ok = (c, msg) => eq(!!c, true, msg);
const unhex = (s) => Uint8Array.from((s.match(/../g) || []).map((x) => parseInt(x, 16)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function section(name, fn) {
  const before = fail;
  try { await fn(); } catch (e) { fail++; log(`FAIL ${name}: exception ${e.stack || e}`); }
  log(`${fail === before ? "ok  " : "BAD "} ${name}`);
}
const norm = (d) => ({
  voltage: d.voltage, current: d.current, soc: d.soc, remaining_ah: d.remaining_ah, nominal_ah: d.nominal_ah,
  cycles: d.cycles, cells: d.cells, temps: d.temps, charge_fet: d.charge_fet, discharge_fet: d.discharge_fet,
  balancing: d.balancing, alarms: d.alarms, info: d.info,
});

const V = await (await fetch("vectors.json")).json();

await section("JBD / Daly request bytes match Python", () => {
  for (const [c, h] of V.jbd_requests) eq(hex(JbdProtocol.request(c)).replace(/ /g, ""), h, `jbd req ${c}`);
  for (const [r, val, h] of V.jbd_write_requests) eq(hex(JbdProtocol.writeRequest(r, unhex(val))).replace(/ /g, ""), h, `jbd write ${r}`);
  for (const [c, h] of V.daly_requests) eq(hex(DalyProtocol.request(c)).replace(/ /g, ""), h, `daly req ${c}`);
});

await section(`parameter decode / encode / show (${V.params.length} rows)`, () => {
  for (const r of V.params) {
    const p = PARAM_BY_KEY[r.key];
    if ("raw" in r) {
      eq(p.decode(unhex(r.raw)), r.decoded, `${r.key} decode ${r.raw}`);
      eq(p.show(p.decode(unhex(r.raw))), r.show, `${r.key} show ${r.raw}`);
    } else if (r.encoded == null) {
      let threw = false;
      try { p.encode(r.value, unhex(r.old)); } catch { threw = true; }
      ok(threw, `${r.key} encode ${r.value} (old ${r.old}) must refuse (overflows the register)`);
    } else {
      eq(hex(p.encode(r.value, unhex(r.old))).replace(/ /g, ""), r.encoded, `${r.key} encode ${r.value} old ${r.old}`);
    }
  }
});

await section(`planChanges safety rules (${V.plan_changes.length} cases)`, () => {
  const raws = Object.fromEntries(Object.entries(V.plan_raw).map(([k, m]) =>
    [k, Object.fromEntries(Object.entries(m).map(([r, h]) => [r, h == null ? null : unhex(h)]))]));
  for (const c of V.plan_changes) {
    const { changes, diffs, errors } = planChanges(raws[c.raw], c.edits);
    const tag = `${c.raw} ${JSON.stringify(c.edits)}`;
    eq(Object.fromEntries([...changes].map(([r, b]) => [String(r), hex(b).replace(/ /g, "")])), c.changes, `${tag} changes`);
    eq(diffs.map(([p, o, n]) => [p.key, o, n]), c.diffs, `${tag} diffs`);
    eq(errors, c.errors, `${tag} errors`);
  }
  // the overflow case Python crashes on: refused with a message
  const r = planChanges({ ...raws.demo }, { dsg_oc: 400 });
  ok(r.errors.length === 1 && /does not fit/.test(r.errors[0]) && !r.changes.size, "dsg_oc 400 A with negative sign convention is refused");
});

await section("JBD parse basic + cells match Python", () => {
  const d = emptyData();
  JbdProtocol.parseBasic(unhex(V.jbd_parse.basic), d);
  JbdProtocol.parseCells(unhex(V.jbd_parse.cells), d);
  eq(norm(d), V.jbd_parse.data, "parsed data");
});

await section("JBD frame extraction: garbage, splits, bad checksum, error status", () => {
  const p = new JbdProtocol();
  const frames = [];
  for (const c of V.jbd_stream.chunks) { for (const b of unhex(c)) p.buf.push(b); frames.push(...p.extractFrames()); }
  eq(frames.map(([c, d]) => [c, hex(d).replace(/ /g, "")]), V.jbd_stream.frames, "frames");
});

await section("Daly full read matches Python", async () => {
  const proto = new DalyProtocol();
  const link = {
    async write(req) {
      let stream = [...req]; // echo must be ignored
      for (const f of V.daly_read.responses[String(req[2])] || []) stream.push(...unhex(f));
      setTimeout(() => { for (let i = 0; i < stream.length; i += 20) proto.onNotify(Uint8Array.from(stream.slice(i, i + 20))); }, 5);
    },
  };
  eq(norm(await proto.read(link)), V.daly_read.data, "daly data");
});

// --- emulator round trips (the same path a real JBD BMS takes) ------------------------
function rig(opts) {
  const world = new DemoWorld(), dev = new FakeJbdDevice(world, 0, { latency: 5, ...opts }), proto = new JbdProtocol();
  dev.notify = (b) => proto.onNotify(b);
  return { world, dev, proto, link: { write: (b) => dev.write(b), connected: () => dev.connected } };
}

await section("emulated JBD: live read", async () => {
  const { proto, link, dev } = rig();
  const d = await proto.read(link);
  eq(d.cells.length, 15, "15 cells");
  ok(Math.abs(d.voltage - d.cells.reduce((a, b) => a + b, 0)) < 0.02, "voltage = sum of cells");
  eq(d.nominal_ah, 47.7, "nominal");
  eq(d.temps.length, 3, "3 temps");
  eq(d.charge_fet, true, "charge fet");
  eq(d.alarms, [], "no alarms");
  dev.dropNext = 1;
  let threw = null;
  try { await proto.read(link); } catch (e) { threw = e; }
  ok(threw instanceof TimeoutError, "lost reply -> TimeoutError");
});

await section("emulated JBD: params, error history, write + save, MOS reset", async () => {
  const { proto, link, dev } = rig();
  const raw = await proto.readParams(link);
  for (const p of JBD_PARAMS) eq(hex(raw[p.reg]), hex(dev.sim.params[p.reg]), `param ${p.key}`);
  eq(dev.factory, false, "left factory mode after reading");
  const errs = await proto.readErrorCounts(link);
  eq(errs.length, 11, "11 counters");
  eq(errs[2], ["discharge overcurrent", 0], "counter names");

  const { changes, errors } = planChanges(raw, { dsg_oc: 90, chg_ot: 60 });
  eq(errors, [], "valid edit");
  await proto.writeRegisters(link, changes);
  eq(dev.factory, false, "left factory mode after writing");
  eq(PARAM_BY_KEY.dsg_oc.decode(dev.sim.params[0x29]), 90, "dsg_oc saved");
  eq(dev.sim.params[0x29][0] & 0x80, 0x80, "negative sign convention kept");
  eq(PARAM_BY_KEY.chg_ot.decode(dev.sim.params[0x18]), 60, "chg_ot saved");

  dev.sim.mosLock = true;
  const d = await proto.read(link);
  eq(d.alarms, ["software MOS lock"], "lock shows as alarm");
  eq(d.discharge_fet, false, "discharge off while locked");
  eq(await proto.setMos(link, true, true), true, "reset acknowledged");
  eq((await proto.read(link)).discharge_fet, true, "discharge back on");
});

await section("emulated JBD: read-back mismatch is NOT saved", async () => {
  const { proto, link, dev } = rig();
  const sent = [];
  dev.onWrite = (req) => sent.push(hex(req));
  const before = hex(dev.sim.params[0x18]);
  const raw = await proto.readParams(link);
  // device acks the write but stores something else
  const orig = dev.write.bind(dev);
  dev.write = async (req) => {
    if (req[1] === 0x5a && req[2] === 0x18) { dev.pending[0x18] = Uint8Array.of(0, 1); return dev.send(jbdResponse(0x18, [])); }
    return orig(req);
  };
  const { changes } = planChanges(raw, { chg_ot: 60 });
  let err = null;
  try { await proto.writeRegisters(link, changes); } catch (e) { err = e; }
  ok(err && /read-back mismatch at register 0x18/.test(err.message), `mismatch reported (${err?.message})`);
  eq(hex(dev.sim.params[0x18]), before, "value not saved");
  eq(sent[sent.length - 1], hex(JbdProtocol.writeRequest(0x01, [0, 0])), "left factory mode WITHOUT save (01 = 00 00)");
});

await section("emulated JBD: no factory-mode ack -> nothing written", async () => {
  const { proto, link, dev } = rig();
  const raw = await proto.readParams(link);
  dev.dropNext = 1;
  let err = null;
  try { await proto.writeRegisters(link, planChanges(raw, { chg_ot: 60 }).changes); } catch (e) { err = e; }
  ok(err && /did not enter factory mode/.test(err.message), "refused");
});

// --- connection loop with a demo pack ----------------------------------------------
await section("Connections: demo pack data, commands, drop + reconnect", async () => {
  const events = [];
  const c = new Connections((k, id, p) => events.push([k, id, p]));
  const p = new Pack({ id: "a", name: "A", demo: 0 });
  c.connect(p, 0.2);
  await sleep(1500);
  ok(events.some(([k]) => k === "connected"), "connected");
  const n = events.filter(([k]) => k === "data").length;
  ok(n >= 3, `polling (${n} readings)`);
  const errs = await c.command("a", "errors");
  eq(errs.length, 11, "errors command");
  const raw = await c.command("a", "params");
  const after = await c.command("a", "write", planChanges(raw, { bal_delta: 25 }).changes);
  eq(PARAM_BY_KEY.bal_delta.decode(after[0x2b]), 25, "write command returns re-read params");
  c.demoDrop("a");
  await sleep(300);
  ok(events.some(([k]) => k === "link_down"), "link_down after drop " + JSON.stringify(events.filter(([k]) => k !== "data").map(([k, , p]) => [k, p])));
  await sleep(6500);
  eq(events.filter(([k]) => k === "connected").length, 2, "reconnected");
  c.disconnect("a");
  await sleep(100);
  ok(events.some(([k]) => k === "disconnected"), "disconnected");
  let rejected = false;
  try { await c.command("a", "errors"); } catch { rejected = true; }
  ok(rejected, "command after disconnect rejected");
});

await section("Connections: two demo packs share the bank load", async () => {
  const c = new Connections(() => {});
  const last = {};
  c.onEvent = (k, id, d) => { if (k === "data") last[id] = d; };
  for (const k of [0, 1, 2]) c.connect(new Pack({ id: `p${k}`, name: `P${k}`, demo: k }), 0.3);
  await sleep(4000);
  c.disconnectAll();
  const cur = [0, 1, 2].map((k) => last[`p${k}`]?.current);
  ok(cur.every((x) => x < -1), `all discharging ${cur}`);
  ok(Math.abs(cur[2]) < Math.abs(cur[0]) * 0.7, "pack 3 (corroded connector) carries less");
});

// --- model --------------------------------------------------------------------------
await section("model: charge tracker, pack state, summary alerts", () => {
  const t = new ChargeTracker(), base = { nominal_ah: 47.7, soc: 80 };
  eq(t.update({ ...base, current: 9 }, 1), false, "charging");
  eq(t.update({ ...base, soc: 98, current: 0.5 }, 2), true, "full once");
  eq(t.update({ ...base, soc: 98, current: 0.5 }, 3), false, "not twice");

  const now = Date.now();
  const mk = (id, d) => Object.assign(new Pack({ id, name: id }), { link: "online", lastUpdate: now, data: { ...emptyData(), nominal_ah: 47.7, remaining_ah: 40, charge_fet: true, discharge_fet: true, ...d } });
  const a = mk("A", { voltage: 58.1, current: -12 }), b = mk("B", { voltage: 58.0, current: -12 }), cc = mk("C", { voltage: 58.0, current: -2, discharge_fet: true });
  let s = summarize([a, b, cc], now, 2, 0.5);
  ok(s.alerts.some(([lv, txt]) => lv === "warn" && txt.startsWith("C carries 8 %")), "low share flagged");
  eq(parallelCheck(s, 0.5)[1], "good", "spread ok");
  cc.data.discharge_fet = false;
  eq(packState(cc, now, 2), ["FAULT: discharge MOS off", "crit"], "MOS off is a fault");
  s = summarize([a, b, cc], now, 2, 0.5);
  ok(s.alerts.some(([lv, txt]) => lv === "crit" && txt.includes("other packs carry its load")), "bank fault text");
  b.data.voltage = 57.0;
  s = summarize([a, b], now, 2, 0.5);
  eq(parallelCheck(s, 0.5)[1], "crit", "spread too high");
  ok(s.alerts.some(([, , k]) => k === "spread"), "spread alert while sharing a load");

  // charging table: packs charge individually at different voltages -> no load share, no spread alert
  const t1 = mk("T1", { voltage: 54.5, current: 9.5 }), t2 = mk("T2", { voltage: 61.9, current: 2.0 });
  s = summarize([t1, t2], now, 2, 0.5);
  eq([s.parallel, s.shares.length, s.alerts.length], [false, 0, 0], "charging table: no share / spread alerts");
  eq(parallelCheck(s, 0.5)[1], "crit", "but the parallel check still says do not connect");
  t2.data.discharge_fet = false;
  s = summarize([t1, t2], now, 2, 0.5);
  ok(s.alerts.some(([lv, txt]) => lv === "crit" && txt === "T2: discharge MOS off"), "fault without bank wording when not sharing");
  a.lastUpdate = now - 60000;
  eq(packState(a, now, 2), ["no data", "warn"], "stale");
  a.hist.add({ ...a.data, cells: [3.5, 3.6], temps: [20] }, now);
  ok(packCsv(a).split("\n")[0].endsWith("cell1,cell2,temp1"), "csv header");
});

log(`\n${fail ? "FAILED" : "PASSED"}: ${pass} checks passed, ${fail} failed`);
document.title = fail ? `FAIL ${fail}` : `PASS ${pass}`;
document.body.dataset.done = "1";
