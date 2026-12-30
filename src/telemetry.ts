import type { M1LaneState, TelemetryModule, TopologyFrame } from "./types";

export function createTelemetry(topology: TopologyFrame): TelemetryModule {
  const lanes: Record<string, M1LaneState> = {};
  const outsidePeopleByEdge: Record<string, number> = {};
  for (const edge of topology.edges) {
    if (edge.isEntry) outsidePeopleByEdge[edge.edgeId] = 0;
    for (const id of edge.lanes) {
      lanes[id] = {
        vehicles: 0, halted: 0, rawSpeedMps: edge.freeSpeedMps,
        ewmaSpeedMps: edge.freeSpeedMps, occupancy: 0, queueVelocity15s: 0,
        staleTicks: 0, confidence: 1,
      };
    }
  }
  return {
    update(frame) {
      // TODO M1. The starter always reports empty lanes.
      return { tick: frame.tick, lanes, outsidePeopleByEdge };
    },
  };
}
