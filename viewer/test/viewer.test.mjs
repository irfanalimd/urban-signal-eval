import { test } from "node:test";
import { strict as assert } from "node:assert";
import { deflateSync, zlibSync } from "fflate";
import { decodeReplayBytes, MAGIC_BYTES, playable } from "../dist/lib/replay.js";
import { clampToPolyline, interpolatePose, isBraking, slerpDeg } from "../dist/lib/interp.js";

test("shortest-arc slerp wraps cleanly across 350 -> 10 degrees", () => {
  assert.ok(Math.abs(slerpDeg(350, 10, 0.5) - 0) < 1e-6);
  assert.ok(Math.abs(slerpDeg(10, 350, 0.5) - 0) < 1e-6);
  assert.ok(Math.abs(slerpDeg(90, 180, 0.5) - 135) < 1e-6);
});

test("unified brake-light rule and coordinate transform", () => {
  assert.equal(isBraking(0.5, 0.5, 0.5), true);
  assert.equal(isBraking(6.0, 6.0, 5.1), true);
  assert.equal(isBraking(6.0, 6.0, 5.5), false);
  const pose = interpolatePose(
    { id: 1, classByte: 0, x: 100, y: 200, thetaDeg: 0, speedMps: 10 },
    { id: 1, classByte: 0, x: 100, y: 210, thetaDeg: 0, speedMps: 10 },
    0.5,
  );
  assert.ok(Math.abs(pose.xThree - 100) < 1e-6);
  assert.ok(Math.abs(pose.zThree + 205) < 1e-6);
  assert.equal(pose.braking, false);
});

test("polyline clamping prevents corner-cutting on turns", () => {
  const arc = [[0, 0], [4, 1], [6, 4], [7, 8]];
  const [cx, cy] = clampToPolyline(4, 5, arc, 3.0);
  assert.ok(cx > 5.5 && cy < 5);
});

test("TRPL v2 binary decoder parses valid zlib frame container", () => {
  const enc = new TextEncoder();
  const h = zlibSync(enc.encode(JSON.stringify({ schemaVersion: "3.0", label: "test", disrupted: false, meta: { nx: 1, ny: 1, xx: [0], yy: [0], lengths: {}, specs: {} }, netPolylines: {}, junctionPolygons: {}, connections: [], incidentEvents: [], scoreSummary: { cost: 123 } })));
  const poseBuf = new Uint8Array(4 + 11);
  const dv = new DataView(poseBuf.buffer);
  dv.setUint16(0, 1, true);
  dv.setUint16(2, 1, true);
  dv.setUint16(4, 7, true);
  dv.setUint8(6, 11); // bus42
  dv.setInt16(7, 1005, true);
  dv.setInt16(9, -200, true);
  dv.setUint16(11, 9000, true);
  dv.setUint16(13, 1250, true);
  const p = zlibSync(poseBuf);
  const d = zlibSync(enc.encode(JSON.stringify([])));
  const out = new Uint8Array(18 + h.length + p.length + d.length);
  out.set(MAGIC_BYTES, 0);
  const hv = new DataView(out.buffer);
  hv.setUint32(6, h.length, true);
  hv.setUint32(10, p.length, true);
  hv.setUint32(14, d.length, true);
  out.set(h, 18);
  out.set(p, 18 + h.length);
  out.set(d, 18 + h.length + p.length);
  const decoded = decodeReplayBytes(out);
  assert.equal(decoded.header.scoreSummary.cost, 123);
  assert.equal(decoded.frames[0].vehicles[0].classByte, 11);
  assert.equal(decoded.frames[0].vehicles[0].x, 100.5);
  assert.equal(decoded.frames[0].vehicles[0].y, -20);
  assert.equal(decoded.frames[0].vehicles[0].thetaDeg, 90);
  assert.equal(decoded.frames[0].vehicles[0].speedMps, 12.5);
  // Corrupt Adler-32 checksum must fail cleanly
  const badCksum = out.slice();
  badCksum[18 + h.length - 1] ^= 0xff;
  assert.throws(() => decodeReplayBytes(badCksum), /checksum/i);
  // Incomplete replay (<1680 frames) rejected by playable()
  assert.throws(() => playable(decoded), /map|duration/i);
  void deflateSync;
});

test("local JS traffic engine emits valid playable TRPL v2 replays across public districts", async () => {
  const { buildDistrictModel, fixedController, loadPublicDistricts, recordLocalTrpl } = await import(
    "../local-engine.mjs"
  );
  const districts = loadPublicDistricts();
  assert.equal(districts.length, 3);
  const model = buildDistrictModel(districts[0]);
  const { trpl, metrics } = recordLocalTrpl(model, fixedController, {
    disrupted: true,
    label: "Test starter",
  });
  assert.ok(metrics.cost > 80 && metrics.people > 500);
  const decoded = decodeReplayBytes(new Uint8Array(trpl));
  playable(decoded);
  assert.equal(decoded.frames.length, 1680);
  assert.equal(decoded.diag.length, 336);
  assert.equal(decoded.header.disrupted, true);
});

test("local JS traffic engine has zero same-lane vehicle overlaps across all public districts", async () => {
  const { buildDistrictModel, fixedController, loadPublicDistricts, runLocalSimulation } = await import(
    "../local-engine.mjs"
  );
  const vehLen = { car: 5.0, bus: 11.5, emerg: 6.5 };
  for (const raw of loadPublicDistricts()) {
    const model = buildDistrictModel(raw);
    for (const disrupted of [false, true]) {
      let overlaps = 0;
      let checkedPairs = 0;
      runLocalSimulation(model, fixedController, {
        disrupted,
        onSecond(_sec, getVehicles) {
          const byLane = new Map();
          for (const v of getVehicles()) {
            let list = byLane.get(v.laneId);
            if (!list) {
              list = [];
              byLane.set(v.laneId, list);
            }
            const rad = (v.angle * Math.PI) / 180;
            const s = v.x * Math.sin(rad) + v.y * Math.cos(rad);
            list.push({ s, len: vehLen[v.kind] ?? 5.0 });
          }
          for (const list of byLane.values()) {
            if (list.length < 2) continue;
            list.sort((a, b) => a.s - b.s);
            for (let i = 1; i < list.length; i++) {
              checkedPairs += 1;
              const back = list[i - 1];
              const front = list[i];
              // Front bumper of `front` minus its length is its rear bumper; must stay ahead of `back`'s front bumper.
              if (front.s - front.len < back.s - 0.05) overlaps += 1;
            }
          }
        },
      });
      assert.ok(checkedPairs > 10000, `${raw.name} checked too few pairs (${checkedPairs})`);
      assert.equal(overlaps, 0, `${raw.name} (${disrupted ? "disrupted" : "ordinary"}) had ${overlaps} bumper overlaps`);
    }
  }
});
