/** Replay round zero with a cold workspace and a separate, bounded ledger. */
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {Broker, type Attempt} from "./broker.js";
import {Budget, check, type Tier} from "./budget.js";
import type {Patch} from "./workspace.js";

export interface SwapReport {
  ticketId: string;
  module: string;
  baseTreeSha: string;
  briefSha256: string;
  originalTier: Tier;
  alternateTier: Tier;
  originalPatchDigest: string | null;
  alternatePatch: Patch;
  originalLastTestExit: number | null;
  alternateTestExit: number;
  alternateStdoutTail: string;
  alternateSpentUsd: number;
}

export interface SwapOptions {
  broker: Broker;
  ticketId: string;
  alternateTier: Tier;
  stateDir: string;
  driver: (attempt: Attempt) => Promise<{assumptions?: string; question?: string | null} | void>;
  fixture: (worktreePath: string) => Promise<{exitCode: number; stdout: string}>;
  budget?: Budget;
}

export async function replayWorkerSwap(options: SwapOptions): Promise<SwapReport> {
  const {broker,ticketId,alternateTier,stateDir,driver,fixture} = options;
  const replay = broker.getReplayInput(ticketId);
  check(alternateTier !== replay.tier, "swap requires another tier");
  const {capWallSec,rateCardDate} = broker.budget_status();
  const budget = options.budget ?? new Budget(":memory:", {
    arm:"free-routing", capUsd:replay.spec.maxUsd, capWallSec, rateCardDate,
  });
  const root = mkdtempSync(join(stateDir, "swap-"));
  try {
    const lead = join(root, "lead");
    const state = join(root, "state");
    mkdirSync(lead, {mode:0o700});
    mkdirSync(state, {mode:0o700});
    for (const [relPath,bytes] of replay.baseFiles) {
      const target = join(lead, relPath);
      mkdirSync(dirname(target), {recursive:true});
      writeFileSync(target, bytes, {flag:"wx"});
    }
    const testCmd = replay.spec.fixtureCmd;
    const alternate = new Broker(lead, state, budget, driver, new Map([[testCmd,fixture]]));
    const {baseTreeSha} = alternate.worker_spawn({...replay.spec,tier:alternateTier});
    await alternate.drain();
    check(baseTreeSha === replay.baseTreeSha, "swap base mismatch");
    const ref = {ticketId};
    const alternatePatch = alternate.worker_diff(ref);
    const testResult = alternate.worker_status(ref).status === "ready"
      ? await alternate.worker_test({ticketId,testCmd})
      : {exitCode:-1, stdoutTail:alternatePatch.boundaryViolation ? "boundary violation" : "worker failed"};
    return {
      ticketId, module:replay.spec.module, baseTreeSha, briefSha256:replay.record.briefSha,
      originalTier:replay.tier, alternateTier, alternatePatch,
      originalPatchDigest:replay.originalPatchDigest, originalLastTestExit:replay.originalLastTestExit,
      alternateTestExit:testResult.exitCode, alternateStdoutTail:testResult.stdoutTail,
      alternateSpentUsd:budget.ticket(ticketId).spentUsd,
    };
  } finally {
    if (!options.budget) budget.close();
    rmSync(root,{recursive:true,force:true});
  }
}
