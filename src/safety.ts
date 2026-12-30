import type { M4JunctionStatus, PhaseIndex, SafetyModule, TopologyFrame } from "./types";

export function createSafety(topology: TopologyFrame): SafetyModule {
  return {
    inspect(frame) {
      const byJunction: Record<string, M4JunctionStatus> = {};
      for (const signal of frame.signals) {
        // TODO M4. Replace both placeholder timing budgets.
        byJunction[signal.junctionId] = {
          ...signal, remainingMaxGreenSec: 0, nextSwitchableTick: frame.tick,
        };
      }
      return { tick: frame.tick, byJunction };
    },
    clamp(frame, proposed) {
      const actions: Record<string, PhaseIndex> = {};
      for (const { junctionId, phase, legalPhases } of frame.signals) {
        const choice = proposed[junctionId];
        // The starter must respect forced switches even when the clock disagrees.
        let fallback = phase;
        for (let step = 1; step < 4 && !legalPhases.includes(fallback); step++) {
          fallback = ((phase + step) % 4) as PhaseIndex;
        }
        actions[junctionId] = legalPhases.includes(choice) ? choice : fallback;
      }
      return actions;
    },
  };
}
