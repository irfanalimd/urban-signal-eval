// Synthetic four-way intersection. The two arrays are in clockwise order.
function edge(edgeId, lengthM, isEntry, ...lanes) {
  return { edgeId, lengthM, freeSpeedMps: 13.89, isEntry, isExit: !isEntry, lanes };
}

const incoming = [
  edge("E_d7", 90, true, "L_55", "L_b3", "L_27"),
  edge("E_b5", 120, true, "L_c8", "L_47", "L_7c"),
  edge("E_09", 105, true, "L_ee", "L_31", "L_e9"),
  edge("E_81", 135, true, "L_f6", "L_18", "L_d8"),
];
const outgoing = [
  edge("E_d2", 120, false, "L_6b", "L_5a", "L_c1"),
  edge("E_b2", 135, false, "L_16", "L_7e", "L_84"),
  edge("E_65", 90, false, "L_1f", "L_ef", "L_d6"),
  edge("E_f0", 105, false, "L_dc", "L_1c", "L_3f"),
];

export const junctionId = "J_c5";
export const approach = incoming[0];

export function topology(rotation = 0) {
  const phaseOffset = rotation === 2 ? 2 : 2 * (rotation % 2);
  const movements = incoming.flatMap((from, i) => {
    function move(lane, turn, offset, targetLane) {
      const to = outgoing[(i + offset) % 4];
      return {
        fromLane: from.lanes[lane], fromEdge: from.edgeId,
        toLane: to.lanes[targetLane], toEdge: to.edgeId, turn,
        phase: (2 * (i % 2) + (turn === "left" ? 1 : 0)) ^ phaseOffset,
      };
    }
    return [
      move(2, "left", 1, 1), move(0, "right", 3, 0),
      move(1, "straight", 2, 1), move(0, "straight", 2, 0),
    ];
  });
  return {
    schemaVersion: "3.0", tick: 0, edges: [...outgoing, ...incoming],
    junctions: [{
      junctionId, initialPhase: phaseOffset, movements,
      incomingEdges: incoming.map(e => e.edgeId), outgoingEdges: outgoing.map(e => e.edgeId),
      minGreenSec: [15, 10, 15, 10], maxGreenSec: [45, 30, 45, 30],
      yellowSec: 2, allRedSec: 3, starveLimitSec: 150,
    }],
  };
}

export function frame(tick, changes = {}) {
  const full = changes.full ?? tick === 0;
  return {
    tick, generation: 0, full,
    laneDeltas: full ? topology().edges.flatMap(edge => edge.lanes.map(laneId => ({
      laneId, revision: 0, vehicles: 0, halted: 0, meanSpeedMps: edge.freeSpeedMps,
    }))) : [],
    outsideDeltas: [], transitEvents: [],
    signals: [{ junctionId, phase: 0, ageSec: tick, legalPhases: [0] }],
    ...changes,
  };
}

// Hand-authored input for testing M2 or M3 before M1 is complete.
export function sampleM1(tick = 0) {
  const lanes = {};
  const outsidePeopleByEdge = {};
  for (const edge of topology().edges) {
    if (edge.isEntry) outsidePeopleByEdge[edge.edgeId] = 0;
    for (const id of edge.lanes) {
      lanes[id] = {
        vehicles: 1, halted: 0, rawSpeedMps: 10, ewmaSpeedMps: 10,
        occupancy: 7.5 / edge.lengthM, queueVelocity15s: 0, staleTicks: 0, confidence: 1,
      };
    }
  }
  return { tick, lanes, outsidePeopleByEdge };
}
