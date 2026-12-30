import type { M2LaneSummary, TopologyFrame, TransitModule } from "./types";

export function createTransitTracker(topology: TopologyFrame): TransitModule {
  const byLane: Record<string, M2LaneSummary> = {};
  for (const edge of topology.edges) {
    for (const id of edge.lanes) {
      byLane[id] = {
        extraBusPassengers: 0, busCount: 0, emergencyCount: 0, minEmergencyEtaSec: null,
      };
    }
  }
  return {
    update(frame, m1) {
      // TODO M2. The starter does not track vehicles between observations.
      return { tick: frame.tick, byLane };
    },
  };
}
