import type { EdgeId, M1Output, M3Graph, TopologyFrame } from "./types";

export function buildGraph(topology: TopologyFrame): M3Graph {
  // TODO M3. The fixed program does not use the network graph.
  return {
    edgeLanes: {}, edgeLengthM: {}, isEntryEdge: {}, isExitEdge: {},
    laneLengthM: {}, laneCapacityVeh: {}, edgeCapacityPerLane: {}, isPinchEdge: {},
    downstream1Hop: {}, nextStraightEdge: {}, corridors: [], freeFlowTravelSec: {},
  };
}

export function computeDynamicOffsets(
  graph: Readonly<M3Graph>, m1: Readonly<M1Output>,
): Readonly<Record<EdgeId, number>> {
  // TODO M3. Compute live travel times.
  return {};
}
