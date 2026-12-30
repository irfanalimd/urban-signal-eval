import type { M3Graph, PhaseIndex, PolicyModule, TopologyFrame } from "./types";

export function createPolicy(topology: TopologyFrame, m3: Readonly<M3Graph>): PolicyModule {
  return {
    decide(tick, m1, m2, m4) {
      // M5 starter. Hold through greens for 30 s and left greens for 15 s.
      const actions: Record<string, PhaseIndex> = {};
      for (const { junctionId, phase, ageSec } of Object.values(m4.byJunction)) {
        const duration = phase % 2 === 0 ? 30 : 15;
        actions[junctionId] = ageSec < duration ? phase : ((phase + 1) % 4) as PhaseIndex;
      }
      return actions;
    },
  };
}
