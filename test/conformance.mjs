// Each exercise can run independently of the other controller modules.
// Covers revision 0, ascending in-frame revisions, resync preservation & omitted lanes,
// recovery after staleTicks > 3, higher non-full generation, 2.5 m/s speed floor,
// multi-ambulance min ETA, all 12 M3Graph fields, and M4 legalPhases order & rotations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { approach, frame, junctionId, sampleM1, topology } from "./fixtures.mjs";

const [laneId, lane1, leftLane] = approach.lanes;
const { edgeId } = approach;
const close = (actual, expected, label = "value") =>
  assert.ok(Math.abs(actual - expected) < 1e-9 * Math.max(1, Math.abs(expected)), `${label}: expected ${expected}, got ${actual}`);
function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

async function load(name) {
  const { outputFiles } = await build({
    entryPoints: [`src/${name}.ts`], bundle: true, platform: "neutral",
    format: "esm", write: false,
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

const exercises = {
  async M1() {
    const { createTelemetry } = await load("telemetry");
    const sensor = createTelemetry(deepFreeze(topology()));
    // Tick 0: revision 0 must be accepted (maxRev starts at -1)
    const start = frame(0, {
      outsideDeltas: [{ edgeId, revision: 0, outsidePeople: 12 }],
    });
    start.laneDeltas.push(
      { laneId, revision: 3, vehicles: 6, halted: 4, meanSpeedMps: 3 },
      { laneId, revision: 2, vehicles: 2, halted: 0, meanSpeedMps: 9 },
    );
    const initial = sensor.update(deepFreeze(start));
    assert.equal(initial.lanes[laneId].vehicles, 6, "M1 tick 0: highest revision vehicles");
    close(initial.lanes[laneId].occupancy, 0.5, "M1 tick 0: occupancy");
    close(initial.lanes[laneId].queueVelocity15s, 0, "M1 tick 0: queueVelocity15s");
    assert.equal(initial.outsidePeopleByEdge[edgeId], 12, "M1 tick 0: revision 0 outsidePeople");

    // Tick 5: ascending duplicate revisions within one frame must select highest once (no double EWMA)
    const tick5 = sensor.update(frame(5, {
      laneDeltas: [
        { laneId, revision: 4, vehicles: 5, halted: 2, meanSpeedMps: 5 },
        { laneId, revision: 5, vehicles: 4, halted: 1, meanSpeedMps: 9 },
        { laneId, revision: 3, vehicles: 99, halted: 99, meanSpeedMps: 0.1 },
      ],
      outsideDeltas: [{ edgeId, revision: 0, outsidePeople: 99 }],
    }));
    assert.equal(tick5.outsidePeopleByEdge[edgeId], 12, "M1 tick 5: ignore duplicate outside revision 0");
    close(tick5.lanes[laneId].ewmaSpeedMps, 0.35 * 9 + 0.65 * 3, "M1 tick 5: single EWMA step on highest revision");
    close(tick5.lanes[laneId].queueVelocity15s, (1 - 4) / 15, "M1 tick 5: queueVelocity15s");

    // Ticks 10..25: 4 consecutive stale ticks (1..3 decay, 4 resets counts/speeds, keeps counting)
    const drop = { laneId, revision: 6, dropped: true };
    for (const tick of [10, 15, 20, 25]) {
      const state = sensor.update(frame(tick, {
        laneDeltas: tick === 10 ? [drop, drop] : [],
      })).lanes[laneId];
      const stale = (tick - 5) / 5;
      assert.equal(state.staleTicks, stale);
      close(state.vehicles, stale <= 3 ? 4 * Math.exp(-0.35 * stale) : 0);
      close(state.confidence, stale <= 3 ? Math.exp(-0.35 * stale) : 0);
      if (stale > 3) close(state.ewmaSpeedMps, approach.freeSpeedMps);
    }

    // Tick 30: recovery after stale > 3 blends 0.35*raw + 0.65*freeSpeed (only tick 0 seeds raw directly)
    const rec = sensor.update(frame(30, {
      laneDeltas: [{ laneId, revision: 7, vehicles: 5, halted: 3, meanSpeedMps: 6 }],
    }));
    assert.equal(rec.lanes[laneId].staleTicks, 0);
    close(rec.lanes[laneId].ewmaSpeedMps, 0.35 * 6 + 0.65 * approach.freeSpeedMps);

    // Tick 35: resync with omitted laneId treats omitted lane as dropped & preserves prior EWMA/lastValid
    const resync = sensor.update(frame(35, {
      full: true,
      generation: 1,
      laneDeltas: topology().edges.flatMap(e => e.lanes.filter(l => l !== laneId).map(l => ({
        laneId: l, revision: 0, vehicles: 0, halted: 0, meanSpeedMps: e.freeSpeedMps,
      }))),
    }));
    assert.equal(resync.outsidePeopleByEdge[edgeId], 0);
    assert.equal(resync.lanes[laneId].staleTicks, 1);
    close(resync.lanes[laneId].vehicles, 5 * Math.exp(-0.35));
    close(resync.lanes[laneId].ewmaSpeedMps, 0.35 * 6 + 0.65 * approach.freeSpeedMps);

    // Lower generation and higher non-full generation must both return last accepted output
    assert.deepEqual(sensor.update(frame(40, { full: true, generation: 0 })), resync);
    assert.deepEqual(sensor.update(frame(45, { full: false, generation: 2 })), resync);
  },

  async M2() {
    const { createTransitTracker } = await load("transit");
    const tracker = createTransitTracker(deepFreeze(topology()));
    // Revision 0, speed floor (< 2.5 m/s -> 2.5), and two ambulances (min ETA)
    const m1Slow = sampleM1(0);
    m1Slow.lanes[laneId].ewmaSpeedMps = 1.5;
    deepFreeze(m1Slow);
    const bus = { vehicleId: "T_10", kind: "bus", revision: 0, laneId, positionM: 50, people: 42 };
    const farAmb = { vehicleId: "T_20", kind: "emerg", revision: 0, laneId, positionM: 40, people: 80 };
    const nearAmb = { vehicleId: "T_21", kind: "emerg", revision: 0, laneId, positionM: 65, people: 80 };
    const first = tracker.update(deepFreeze(frame(0, { transitEvents: [bus, bus, farAmb, nearAmb] })), m1Slow);
    assert.equal(Object.keys(first.byLane).length, 24, "M2: byLane must include all 24 topology lanes");
    assert.equal(first.byLane[laneId].extraBusPassengers, 41, "M2: extraBusPassengers (people - 1, deduped)");
    assert.equal(first.byLane[laneId].busCount, 1, "M2: busCount");
    assert.equal(first.byLane[laneId].emergencyCount, 2, "M2: emergencyCount");
    close(first.byLane[laneId].minEmergencyEtaSec, (90 - 65) / 2.5, "M2: minEmergencyEtaSec with 2.5 m/s floor");

    const removed = { ...bus, revision: 1, laneId: null, positionM: 0 };
    const next = tracker.update(frame(5, { transitEvents: [removed, bus] }), sampleM1(5));
    assert.equal(next.byLane[laneId].busCount, 0);
    assert.equal(next.byLane[laneId].emergencyCount, 2);

    const back = { ...bus, revision: 2, laneId: lane1 };
    const moved = tracker.update(frame(10, { transitEvents: [removed, back] }), sampleM1(10));
    assert.equal(moved.byLane[laneId].busCount, 0);
    assert.equal(moved.byLane[lane1].busCount, 1);

    const reset = tracker.update(frame(15, { full: true, generation: 1 }), sampleM1(15));
    assert.equal(reset.byLane[laneId].emergencyCount, 0);
    assert.equal(reset.byLane[lane1].busCount, 0);
    assert.deepEqual(tracker.update(frame(20, { full: true, generation: 0 }), sampleM1(20)), reset);
    assert.deepEqual(tracker.update(frame(25, { full: false, generation: 2 }), sampleM1(25)), reset);
  },

  async M3() {
    const { buildGraph, computeDynamicOffsets } = await load("topology");
    const topo = deepFreeze(topology());
    const graph = deepFreeze(buildGraph(topo));
    // Verify all 12 M3Graph fields, exit edges, and pinch boundary (cap <= 15 <=> length <= 112.5)
    assert.deepEqual(graph.edgeLanes[edgeId], approach.lanes, "M3: edgeLanes");
    assert.equal(graph.edgeLengthM[edgeId], 90, "M3: edgeLengthM");
    assert.equal(graph.isEntryEdge[edgeId], true, "M3: isEntryEdge");
    assert.equal(graph.isExitEdge[edgeId], false, "M3: isExitEdge (entry)");
    assert.equal(graph.isExitEdge.E_65, true, "M3: isExitEdge (exit)");
    assert.equal(graph.laneLengthM[laneId], 90, "M3: laneLengthM");
    close(graph.laneCapacityVeh[laneId], 90 / 7.5, "M3: laneCapacityVeh");
    close(graph.edgeCapacityPerLane[edgeId], 90 / 7.5, "M3: edgeCapacityPerLane");
    assert.equal(graph.isPinchEdge[edgeId], true, "M3: isPinchEdge (cap <= 15)");
    assert.equal(graph.isPinchEdge.E_b5, false, "M3: isPinchEdge (cap > 15)"); // 120 / 7.5 = 16 > 15
    assert.deepEqual(graph.downstream1Hop[laneId], ["E_65", "E_f0"], "M3: downstream1Hop straight+right");
    assert.deepEqual(graph.downstream1Hop[leftLane], ["E_b2"], "M3: downstream1Hop left");
    assert.deepEqual(graph.downstream1Hop.L_1f, [], "M3: exit lane downstream1Hop empty");
    assert.equal(graph.nextStraightEdge[edgeId], "E_65", "M3: nextStraightEdge");
    assert.equal(graph.nextStraightEdge.E_65, null, "M3: exit nextStraightEdge null");
    close(graph.freeFlowTravelSec[edgeId], 90 / 13.89, "M3: freeFlowTravelSec");
    assert.deepEqual(graph.corridors, [
      ["E_09", "E_d2"], ["E_81", "E_b2"], ["E_b5", "E_f0"], ["E_d7", "E_65"],
    ], "M3: corridors sorted by first edge ID");
    // Dynamic offsets respect 2.5 m/s speed floor on non-exits and freeFlowTravelSec on exits
    const m1 = sampleM1();
    m1.lanes[laneId].ewmaSpeedMps = 1.0;
    m1.lanes[lane1].ewmaSpeedMps = 2.0;
    const offsets = computeDynamicOffsets(graph, deepFreeze(m1));
    close(offsets[edgeId], 90 / 2.5);
    close(offsets.E_65, 90 / 13.89);
  },

  async M4() {
    const { createSafety } = await load("safety");
    for (const rot of [0, 1, 2, 3]) {
      const safety = createSafety(deepFreeze(topology(rot)));
      const state = safety.inspect(deepFreeze(frame(0))).byJunction[junctionId];
      assert.equal(state.remainingMaxGreenSec, 45, `M4 rot=${rot}: remainingMaxGreenSec at tick 0`);
      assert.equal(state.nextSwitchableTick, 15, `M4 rot=${rot}: nextSwitchableTick at tick 0`);
      // Preserve unsorted legalPhases order verbatim
      const unsorted = frame(15, {
        signals: [{ junctionId, phase: 0, ageSec: 15, legalPhases: [3, 0, 1] }],
      });
      assert.deepEqual(safety.inspect(unsorted).byJunction[junctionId].legalPhases, [3, 0, 1], `M4 rot=${rot}: preserve legalPhases order`);
      // Illegal proposal when current phase IS legal must hold current phase
      assert.equal(safety.clamp(unsorted, { [junctionId]: 2 })[junctionId], 0, `M4 rot=${rot}: clamp illegal proposal to legal hold`);
      // Synthetic transition with negative ageSec
      const transition = frame(20, {
        signals: [{ junctionId, phase: 1, ageSec: -5, legalPhases: [1] }],
      });
      const pending = safety.inspect(transition).byJunction[junctionId];
      assert.equal(pending.remainingMaxGreenSec, 30);
      assert.equal(pending.nextSwitchableTick, 35);
      assert.equal(safety.clamp(transition, { [junctionId]: 0 })[junctionId], 1);
      // Forced switch when current phase is illegal picks next cyclic legal phase
      const forced = frame(45, { signals: [{ junctionId, phase: 0, ageSec: 45, legalPhases: [3, 1] }] });
      assert.equal(safety.clamp(forced, { [junctionId]: 0 })[junctionId], 1);
    }
  },
};

const selected = process.argv.slice(2);
for (const id of selected.length ? selected : Object.keys(exercises)) {
  if (!Object.hasOwn(exercises, id)) throw new Error("Choose M1, M2, M3 or M4");
  test(id, exercises[id]);
}
