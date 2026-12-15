#!/usr/bin/env python3
"""Generate test vectors from the desktop Python code (bms_ble.py), so the
JavaScript port in web/js/protocol.js is checked against the original.

    .venv/bin/python web/test/make_vectors.py      # writes web/test/vectors.json
"""
import asyncio
import json
import os
import random
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)

from bms_ble import (JBD_PARAMS, BmsData, DalyProtocol, JbdProtocol,  # noqa: E402
                     plan_changes)
from bms_worker import DemoPackSim  # noqa: E402

rnd = random.Random(42)
H = lambda b: None if b is None else bytes(b).hex()


def data_dict(d: BmsData):
    return {k: getattr(d, k) for k in ("voltage", "current", "soc", "remaining_ah", "nominal_ah",
                                       "cycles", "cells", "temps", "charge_fet", "discharge_fet",
                                       "balancing", "alarms")} | {"info": d.info}


def jbd_frame(cmd, payload, status=0):
    body = bytes([status, len(payload)]) + bytes(payload)
    return b"\xDD" + bytes([cmd]) + body + JbdProtocol.checksum(body).to_bytes(2, "big") + b"\x77"


def main():
    v = {}
    # --- requests --------------------------------------------------------------
    v["jbd_requests"] = [[c, H(JbdProtocol.request(c))] for c in (0x03, 0x04, 0x10, 0x29, 0xAA)]
    v["jbd_write_requests"] = [[r, H(val), H(JbdProtocol.write_request(r, val))] for r, val in
                               ((0x00, b"\x56\x78"), (0x01, b"\x28\x28"), (0x01, b"\x00\x00"),
                                (0xE1, b"\x00\x00"), (0xE1, b"\x00\x02"), (0x29, b"\xd7\x1c"))]
    v["daly_requests"] = [[c, H(DalyProtocol.request(c))] for c in range(0x90, 0x99)]

    # --- params: decode / encode / show ----------------------------------------
    rows = []
    for p in JBD_PARAMS:
        for raw in (b"\x00\x00", b"\x0d\x35", b"\x10\x68", b"\xd7\x1c", b"\x12\x1a", b"\xff\xff",
                    bytes([rnd.randrange(256), rnd.randrange(256)])):
            val = p.decode(raw)
            rows.append({"key": p.key, "raw": H(raw), "decoded": val, "show": p.show(val)})
        for value in (p.lo, p.hi, (p.lo + p.hi) / 2, round(rnd.uniform(p.lo, p.hi), 2), 45.05, 3.25):
            for old in (b"\x10\x00", b"\xd7\x1c"):
                try:
                    enc = H(p.encode(value, old))
                except OverflowError:       # bms_ble crashes here; the JS port refuses instead
                    enc = None
                rows.append({"key": p.key, "value": value, "old": H(old), "encoded": enc})
    v["params"] = rows

    # --- plan_changes ------------------------------------------------------------
    base = DemoPackSim(0).params
    cases = [
        {}, {"chg_ot": 45}, {"chg_ot": 45, "dsg_oc": 80}, {"dsg_oc": 105}, {"chg_oc": 600}, {"chg_oc": 300},
        {"chg_ot": 30}, {"cell_ov": 4200, "cell_ov_rel": 4250}, {"cycle_cap": 50},
        {"design_cap": 30}, {"nope": 1}, {"pack_uv": 45, "pack_uv_rel": 44}, {"bal_delta": 20, "bal_start": 3800},
        {"chg_ut": -5.25}, {"cell_full": 4100, "cell_empty": 3100}, {"chg_ot": 33.75},
    ]
    missing = dict(base)
    missing[0x18] = None
    out = []
    for raws, name in ((base, "demo"), (missing, "missing_chg_ot")):
        for edits in cases + ([{"chg_ot": 40}, {"chg_ot_rel": 30}] if name != "demo" else []):
            changes, diffs, errors = plan_changes(raws, edits)
            out.append({"raw": name, "edits": edits,
                        "changes": {str(r): H(b) for r, b in changes.items()},
                        "diffs": [[p.key, o, n] for p, o, n in diffs], "errors": errors})
    v["plan_raw"] = {"demo": {str(r): H(b) for r, b in base.items()},
                     "missing_chg_ot": {str(r): H(b) for r, b in missing.items()}}
    v["plan_changes"] = out

    # --- JBD parse ---------------------------------------------------------------
    basic = bytes.fromhex(
        "15 2c ff 38 0f a0 12 a2 00 0c 32 6e 00 05 00 00 10 02 23 56 01 0e 03 0b 9f 0b a5 0b b0".replace(" ", ""))
    cells = bytes.fromhex("0e 7a 0e 80 0e 76 0e 81 0e 7f 0e 7c 0e 79 0e 7e 0e 78 0e 82 0e 7b 0e 7d 0e 77 0e 80".replace(" ", ""))
    d = BmsData()
    JbdProtocol.parse_basic(basic, d)
    JbdProtocol.parse_cells(cells, d)
    v["jbd_parse"] = {"basic": H(basic), "cells": H(cells), "data": data_dict(d)}

    # --- JBD stream: garbage, split frames, bad checksum, error status ------------
    p = JbdProtocol()
    stream = (b"\x01\x02" + jbd_frame(0x03, basic)[:9] + jbd_frame(0x03, basic)[9:] +
              b"\xDD\x04\x00\x02\x01\x01\x00\x00\x77" +          # bad checksum
              jbd_frame(0x04, cells) + jbd_frame(0x29, b"\x12\x34", status=0x80) + jbd_frame(0x00, b""))
    chunks = [stream[i:i + 20] for i in range(0, len(stream), 20)]
    frames = []
    for c in chunks:
        p.buf += c
        frames += p.extract_frames()
    v["jbd_stream"] = {"chunks": [H(c) for c in chunks], "frames": [[f[0], H(f[1])] for f in frames]}

    # --- Daly full read through a fake client ------------------------------------
    def daly_resp(cmd, data8):
        b = bytes([0xA5, 0x01, cmd, 0x08]) + bytes(data8)
        return b + bytes([sum(b) & 0xFF])

    cellv = [3301 + 7 * k for k in range(16)]
    resp = {
        0x90: [daly_resp(0x90, [0x02, 0x10, 0, 0, 0x75, 0x9a, 0x02, 0x9e])],
        0x93: [daly_resp(0x93, [2, 1, 0, 7, 0x00, 0x00, 0xa4, 0x10])],
        0x94: [daly_resp(0x94, [16, 3, 0, 0, 0, 0x00, 0x2a, 0])],
        0x95: [daly_resp(0x95, [f + 1] + sum(([c >> 8, c & 0xFF] for c in cellv[f * 3:f * 3 + 3]), [])
                         + [0] * (7 - 2 * len(cellv[f * 3:f * 3 + 3])))
               for f in range(6)],
        0x96: [daly_resp(0x96, [1, 62, 63, 61, 0, 0, 0, 0])],
        0x97: [daly_resp(0x97, [0x05, 0x80, 0, 0, 0, 0, 0, 0])],
        0x98: [daly_resp(0x98, [0x01, 0x00, 0x04, 0x00, 0x00, 0x10, 0x00, 0x00])],
    }

    class FakeClient:
        def __init__(self, proto):
            self.proto = proto

        async def write_gatt_char(self, _uuid, req, response=False):
            stream = bytes(req)  # echo of the request: must be ignored
            for f in resp.get(req[2], []):
                stream += f
            loop = asyncio.get_running_loop()
            for i in range(0, len(stream), 20):
                loop.call_soon(self.proto.on_notify, None, bytearray(stream[i:i + 20]))

    async def daly():
        proto = DalyProtocol()
        return await proto.read(FakeClient(proto))

    v["daly_read"] = {"responses": {str(k): [H(f) for f in fs] for k, fs in resp.items()},
                      "data": data_dict(asyncio.run(daly()))}

    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vectors.json")
    with open(path, "w") as fh:
        json.dump(v, fh, indent=1)
    print(f"wrote {path}: {len(v['params'])} param rows, {len(v['plan_changes'])} plan cases")


if __name__ == "__main__":
    main()
