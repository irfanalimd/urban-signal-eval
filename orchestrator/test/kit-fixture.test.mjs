import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Budget } from "../dist/budget.js";
import { Broker } from "../dist/broker.js";
import { createKitFixtures } from "../dist/kit-fixture.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CANDIDATE_KIT = existsSync(join(REPO_ROOT, "candidate", "eval.json"))
  ? join(REPO_ROOT, "candidate")
  : REPO_ROOT;

const VALID_SAFETY_TS = `import type { JointAction, JunctionId, M4JunctionStatus, M4Output, PhaseIndex, SafetyModule, TopologyFrame, WireTickFrame } from "./types";

export function createSafety(topology: TopologyFrame): SafetyModule {
  const specs = new Map<JunctionId, { min: readonly [number, number, number, number]; max: readonly [number, number, number, number] }>();
  for (const j of topology.junctions) specs.set(j.junctionId, { min: j.minGreenSec, max: j.maxGreenSec });
  return {
    inspect(frame: WireTickFrame): M4Output {
      const byJunction: Record<JunctionId, M4JunctionStatus> = {};
      for (const s of frame.signals) {
        const sp = specs.get(s.junctionId)!;
        const remainingMaxGreenSec = Math.max(0, sp.max[s.phase] - Math.max(0, s.ageSec));
        const nextSwitchableTick = frame.tick + Math.max(0, sp.min[s.phase] - s.ageSec);
        byJunction[s.junctionId] = {
          junctionId: s.junctionId, phase: s.phase, ageSec: s.ageSec, legalPhases: [...s.legalPhases],
          remainingMaxGreenSec, nextSwitchableTick,
        };
      }
      return { tick: frame.tick, byJunction };
    },
    clamp(frame: WireTickFrame, proposed: JointAction): JointAction {
      const out: Record<JunctionId, PhaseIndex> = {};
      for (const s of frame.signals) {
        const p = proposed[s.junctionId];
        if (typeof p === "number" && s.legalPhases.includes(p)) {
          out[s.junctionId] = p;
        } else {
          let chosen: PhaseIndex = s.legalPhases[0];
          for (let step = 0; step < 4; step++) {
            const cand = ((s.phase + step) % 4) as PhaseIndex;
            if (s.legalPhases.includes(cand)) { chosen = cand; break; }
          }
          out[s.junctionId] = chosen;
        }
      }
      return out;
    },
  };
}
`;

test("createKitFixtures runs real candidate conformance:M4 against isolated Broker worktrees without mutation", async t => {
  const root = mkdtempSync(join(tmpdir(), "traffic-real-kit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lead = join(root, "lead");
  const state = join(root, "state");
  mkdirSync(lead, { recursive: true });
  mkdirSync(state, { recursive: true });
  for (const item of ["package.json", "tsconfig.json", "eval.json", "src", "runtime", "test"]) {
    cpSync(join(CANDIDATE_KIT, item), join(lead, item), { recursive: true });
  }
  symlinkSync(join(CANDIDATE_KIT, "node_modules"), join(lead, "node_modules"), "dir");
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: lead });

  const budget = new Budget(join(state, "run.db"), {
    arm: "hybrid",
    capUsd: 5,
    capWallSec: 600,
    rateCardDate: "2026-12-28",
  });
  t.after(() => budget.close());

  const fixtures = createKitFixtures(lead);
  const broker = new Broker(
    lead,
    state,
    budget,
    async attempt => {
      const target = join(attempt.worktreePath, "src/safety.ts");
      if (attempt.round === 0) {
        // Starter-like failing M4 on round 0
        writeFileSync(target, readFileSync(target, "utf8") + "\n// round 0 attempt\n");
      } else {
        writeFileSync(target, VALID_SAFETY_TS);
      }
      return { assumptions: `round ${attempt.round}` };
    },
    fixtures,
  );

  broker.worker_spawn({
    ticketId: "m4_real",
    module: "M4",
    ownedFiles: ["src/safety.ts"],
    brief: "Implement M4 safety contract",
    fixtureCmd: "conformance:M4",
    maxUsd: 0.5,
    maxTurns: 4,
  });
  await broker.worker_wait({ ticketIds: ["m4_real"], mode: "all", timeoutSec: 15 });

  // Round 0 fails real conformance:M4 cleanly
  const r0 = await broker.worker_test({ ticketId: "m4_real", testCmd: "conformance:M4" });
  assert.notEqual(r0.exitCode, 0);

  // Repair round 1 passes real tsc --noEmit + conformance:M4 and applies cleanly to lead
  broker.worker_repair({
    ticketId: "m4_real",
    feedback: r0.stdoutTail,
    failingFixture: "conformance:M4",
    maxUsd: 0.5,
  });
  await broker.worker_wait({ ticketIds: ["m4_real"], mode: "all", timeoutSec: 15 });
  const r1 = await broker.worker_test({ ticketId: "m4_real", testCmd: "conformance:M4" });
  assert.equal(r1.exitCode, 0, r1.stdoutTail);
  const acc = broker.worker_accept({ ticketId: "m4_real" });
  assert.equal(acc.applied, true);
  assert.equal(readFileSync(join(lead, "src/safety.ts"), "utf8"), VALID_SAFETY_TS);
});
