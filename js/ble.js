// ble.js - Web Bluetooth side (port of MultiWorker in bms_worker.py).
// One async loop per pack. Connecting is serialised with a lock (adapters
// handle simultaneous connection attempts badly); once connected, packs are
// polled concurrently. Commands (errors / reset / params / write) are queued
// and run between two polls, so nothing overlaps on one BMS.
import { PROTOCOLS, JbdProtocol, DalyProtocol, TimeoutError, LinkLost } from "./protocol.js";
import { DemoWorld, FakeJbdDevice } from "./demo.js";

const NAME_PREFIXES = ["xiaoxiang", "Xiaoxiang", "JBD", "jbd", "SP0", "SP1", "SP2", "DL-", "Daly", "DALY"];
const SERVICES = [0xff00, 0xfff0];

export const bluetoothAvailable = () => typeof navigator !== "undefined" && !!navigator.bluetooth;

export async function bluetoothState() {
  if (!bluetoothAvailable()) return "unsupported";
  try { return (await navigator.bluetooth.getAvailability()) ? "ok" : "off"; } catch { return "ok"; }
}

class Mutex {
  constructor() { this.p = Promise.resolve(); }
  run(fn) {
    const next = this.p.then(fn, fn);
    this.p = next.catch(() => {});
    return next;
  }
}

class Job {
  constructor() { this.cancelled = false; this.wakers = new Set(); this.cmds = []; }
  cancel() { this.cancelled = true; this.wake(); }
  wake() { for (const w of this.wakers) w(); this.wakers.clear(); }
  /** sleep until timeout, cancel, or wake() */
  sleep(ms) {
    if (this.cancelled) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.wakers.delete(done); resolve(); };
      const t = setTimeout(done, ms);
      this.wakers.add(done);
    });
  }
}

class Cancelled extends Error {}

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out`)), ms); })])
    .finally(() => clearTimeout(t));
}

export class Connections {
  /** onEvent(kind, packId, payload) - kinds: status, connected, link_down, data, disconnected */
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.jobs = new Map();
    this.devices = new Map(); // deviceId -> BluetoothDevice (granted this session)
    this.lock = new Mutex();
    this.world = new DemoWorld();
    this.fakes = new Map();
  }

  post(kind, id, payload) { this.onEvent(kind, id, payload); }

  // --- device picking ------------------------------------------------------
  /** Opens Chrome's device picker. Must be called from a user gesture. */
  async pickDevice(showAll = false) {
    const opts = showAll
      ? { acceptAllDevices: true, optionalServices: SERVICES }
      : {
        filters: [...SERVICES.map((s) => ({ services: [s] })), ...NAME_PREFIXES.map((namePrefix) => ({ namePrefix }))],
        optionalServices: SERVICES,
      };
    const dev = await navigator.bluetooth.requestDevice(opts);
    this.devices.set(dev.id, dev);
    return dev;
  }

  /** Devices this site was allowed to use before (Chrome keeps the permission). */
  async rememberedDevices() {
    if (!bluetoothAvailable() || !navigator.bluetooth.getDevices) return [];
    try {
      const list = await navigator.bluetooth.getDevices();
      for (const d of list) if (!this.devices.has(d.id)) this.devices.set(d.id, d);
      return list;
    } catch { return []; }
  }

  async findDevice(pack) {
    if (this.devices.has(pack.deviceId)) return this.devices.get(pack.deviceId);
    await this.rememberedDevices();
    return this.devices.get(pack.deviceId) || null;
  }

  // --- control -------------------------------------------------------------
  connect(pack, interval) {
    this.disconnect(pack.id);
    const job = new Job();
    this.jobs.set(pack.id, job);
    const run = pack.demo != null ? this.runDemo(job, pack, interval) : this.run(job, pack, interval);
    run.catch((e) => { if (!(e instanceof Cancelled)) console.error(e); })
      .finally(() => {
        for (const c of job.cmds) c.reject(new Error("disconnected"));
        job.cmds.length = 0;
        if (this.jobs.get(pack.id) === job) this.jobs.delete(pack.id);
        this.post("disconnected", pack.id);
      });
  }

  disconnect(id) {
    const job = this.jobs.get(id);
    if (job) { this.jobs.delete(id); job.cancel(); }
  }

  disconnectAll() { for (const id of [...this.jobs.keys()]) this.disconnect(id); }
  isRunning(id) { return this.jobs.has(id); }

  /** Queue a command for a connected pack; resolves with its result. */
  command(id, name, arg) {
    const job = this.jobs.get(id);
    if (!job) return Promise.reject(new Error("not connected"));
    return new Promise((resolve, reject) => { job.cmds.push({ name, arg, resolve, reject }); job.wake(); });
  }

  setDemoScenario(s) { this.world.setScenario(s); }

  // --- inside the loop -----------------------------------------------------
  async exec(proto, link, { name, arg }) {
    if (!(proto instanceof JbdProtocol)) throw new Error(`'${name}' is only implemented for JBD BMS`);
    if (name === "errors") return proto.readErrorCounts(link);
    if (name === "reset") return proto.setMos(link, true, true);
    if (name === "params") return proto.readParams(link);
    if (name === "write") { await proto.writeRegisters(link, arg); return proto.readParams(link); }
    throw new Error(`unknown command ${name}`);
  }

  async pollLoop(job, pack, proto, link, interval) {
    while (!job.cancelled && link.connected()) {
      try {
        this.post("data", pack.id, await proto.read(link));
      } catch (e) {
        if (!(e instanceof TimeoutError)) throw e;
        this.post("status", pack.id, `warn: ${e.message}`);
      }
      const until = Date.now() + interval * 1000;
      while (!job.cancelled && link.connected()) {
        const cmd = job.cmds.shift();
        if (cmd) {
          try { cmd.resolve(await this.exec(proto, link, cmd)); } catch (e) { cmd.reject(e); }
          continue;
        }
        const left = until - Date.now();
        if (left <= 0) break;
        await job.sleep(left);
      }
    }
  }

  async run(job, pack, interval) {
    while (!job.cancelled) {
      let device = null, onDisc = null, protoRef = null, notifyCh = null, onValue = null;
      try {
        this.post("status", pack.id, "waiting to connect…");
        const { proto, link } = await this.lock.run(async () => {
          if (job.cancelled) throw new Cancelled();
          device = await this.findDevice(pack);
          if (!device) {
            const e = new Error("this browser forgot the device – tap Connect to pick it again");
            e.needsPick = true;
            throw e;
          }
          this.post("status", pack.id, "connecting…");
          const server = await withTimeout(device.gatt.connect(), 20000, "connect");
          onDisc = () => { protoRef?.abort(); job.wake(); };
          device.addEventListener("gattserverdisconnected", onDisc);
          let key = pack.protocol, svc = null;
          for (const P of key ? [PROTOCOLS[key]] : [JbdProtocol, DalyProtocol]) {
            try { svc = await server.getPrimaryService(P.SERVICE); key = P.key; break; } catch { /* try next */ }
          }
          if (!svc) {
            const e = new Error("no JBD (FF00) or Daly (FFF0) service – set the protocol in Batteries, or this is not a supported BMS");
            e.fatal = true;
            throw e;
          }
          const proto = protoRef = new PROTOCOLS[key]();
          notifyCh = await svc.getCharacteristic(PROTOCOLS[key].NOTIFY);
          const writeCh = await svc.getCharacteristic(PROTOCOLS[key].WRITE);
          const withResponse = !writeCh.properties.writeWithoutResponse;
          onValue = (ev) => {
            const v = ev.target.value;
            proto.onNotify(new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)));
          };
          notifyCh.addEventListener("characteristicvaluechanged", onValue);
          await notifyCh.startNotifications();
          const link = {
            write: (b) => (withResponse ? writeCh.writeValueWithResponse(b) : writeCh.writeValueWithoutResponse(b)),
            connected: () => device.gatt.connected,
          };
          return { proto, link };
        });
        this.post("connected", pack.id, { name: device.name || pack.deviceName, proto: proto.name });
        await this.pollLoop(job, pack, proto, link, interval);
      } catch (e) {
        if (e instanceof Cancelled) break;
        if (e.needsPick || e.fatal) { this.post("status", pack.id, e.message); this.post("fatal", pack.id, e); break; }
        this.post("status", pack.id, e instanceof LinkLost ? "connection lost – reconnecting" : `error: ${e.message} – retrying`);
      } finally {
        if (device) {
          if (onDisc) device.removeEventListener("gattserverdisconnected", onDisc);
          if (onValue) notifyCh.removeEventListener("characteristicvaluechanged", onValue);
          try { if (device.gatt.connected) device.gatt.disconnect(); } catch { /* ignore */ }
        }
      }
      if (job.cancelled) break;
      this.post("link_down", pack.id);
      await job.sleep(5000);
    }
  }

  async runDemo(job, pack, interval) {
    while (!job.cancelled) {
      let dev = null;
      try {
        const { proto, link } = await this.lock.run(async () => {
          if (job.cancelled) throw new Cancelled();
          this.post("status", pack.id, "connecting…");
          await job.sleep(400);
          dev = new FakeJbdDevice(this.world, pack.demo);
          this.fakes.set(pack.id, dev);
          const proto = dev.proto = new JbdProtocol();
          dev.notify = (b) => proto.onNotify(b);
          return { proto, link: { write: (b) => dev.write(b), connected: () => dev.connected } };
        });
        this.post("connected", pack.id, { name: `Demo ${pack.demo + 1}`, proto: "demo" });
        await this.pollLoop(job, pack, proto, link, interval);
      } catch (e) {
        if (e instanceof Cancelled) break;
        this.post("status", pack.id, e instanceof LinkLost ? "connection lost – reconnecting" : `error: ${e.message} – retrying`);
      } finally {
        if (dev) dev.connected = false;
      }
      if (job.cancelled) break;
      this.post("link_down", pack.id);
      await job.sleep(5000);
    }
  }

  /** demo test hooks */
  demoFault(id) {
    const d = this.fakes.get(id);
    if (d) d.sim.mosLock = true;
  }
  demoDrop(id) {
    const d = this.fakes.get(id);
    if (d) { d.connected = false; d.proto?.abort(); this.jobs.get(id)?.wake(); }
  }
}
