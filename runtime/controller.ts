import type {
  JointAction, M1Output, M2Output, M3Graph, M4Output, TopologyFrame, WireTickFrame,
} from "../src/types";
import { createPolicy } from "../src/policy";

type Init = { type: "init"; topology: TopologyFrame } & (
  | { mode: "full" }
  | { mode: "m5_only"; m3: M3Graph }
);
type Tick =
  | { type: "tick"; frame: WireTickFrame }
  | { type: "tick_m5"; tick: number; m1: M1Output; m2: M2Output; m4: M4Output };

export async function open(
  init: Init, snapshot: <T>(value: T, kind?: string) => T,
): Promise<(msg: Tick) => JointAction> {
  const { topology } = init;
  if (init.mode === "m5_only") {
    const policy = createPolicy(topology, init.m3);
    return msg => {
      if (msg.type !== "tick_m5") throw new Error();
      // The host applies the safety clamp in this mode.
      return policy.decide(msg.tick, msg.m1, msg.m2, msg.m4);
    };
  }

  // Lazily load the other modules so even their initializers stay out of M5-only runs.
  const { createTelemetry } = await import("../src/telemetry");
  const { createTransitTracker } = await import("../src/transit");
  const { buildGraph } = await import("../src/topology");
  const { createSafety } = await import("../src/safety");
  const telemetry = createTelemetry(topology);
  const transit = createTransitTracker(topology);
  const safety = createSafety(topology);
  const policy = createPolicy(topology, snapshot(buildGraph(topology), "m3"));

  return msg => {
    if (msg.type !== "tick") throw new Error();
    const { frame } = msg;
    const m1 = snapshot(telemetry.update(frame), "m1");
    const m2 = snapshot(transit.update(frame, m1), "m2");
    const m4 = snapshot(safety.inspect(frame), "m4");
    const proposal = snapshot(policy.decide(frame.tick, m1, m2, m4), "action");
    return safety.clamp(frame, proposal);
  };
}
