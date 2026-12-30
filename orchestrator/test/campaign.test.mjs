import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runOrchestrationCampaign } from "../dist/campaign.js";

async function mockUpstream(t) {
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      usage: { input_tokens: 400, output_tokens: 80 },
      output: [{ type: "message", content: "ok" }],
    }));
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise(r => server.close(() => r())));
  return `http://127.0.0.1:${server.address().port}`;
}

function makeLead(t, root, name) {
  const lead = join(root, name);
  const state = join(root, name + "-state");
  mkdirSync(join(lead, "src"), { recursive: true });
  mkdirSync(state, { recursive: true });
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: lead });
  writeFileSync(join(lead, "src/types.ts"), "export type Id = string;\n");
  writeFileSync(join(lead, "src/telemetry.ts"), "export const x = 0;\n");
  return { lead, state, dbPath: join(state, "run.db") };
}

test("campaign harness runs solo and hybrid arms with metering, rescue detection, and worker-swap", async t => {
  const root = mkdtempSync(join(tmpdir(), "traffic-campaign-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstreamBaseUrl = await mockUpstream(t);
  const fixtures = new Map([
    ["m1", async dir => ({ exitCode: readFileSync(join(dir, "src/telemetry.ts"), "utf8").includes("1") ? 0 : 1, stdout: "ok" })],
  ]);

  // 1. Solo arm cannot delegate and records blocked native subagent attempt
  const soloWs = makeLead(t, root, "solo");
  const solo = await runOrchestrationCampaign({
    runId: "solo-1",
    arm: "solo",
    capUsd: 2,
    capWallSec: 600,
    leadPath: soloWs.lead,
    stateDir: soloWs.state,
    dbPath: soloWs.dbPath,
    upstreamBaseUrl,
    fixtures,
    workerDriver: async () => {},
    leadDriver: async ctx => {
      await fetch(ctx.proxy.url + "/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ctx.leadToken}` },
        body: JSON.stringify({ model: "gpt-5.4", max_output_tokens: 100 }),
      }).then(r => r.text());
      const blk = await fetch(ctx.proxy.url + "/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ctx.leadToken}` },
        body: JSON.stringify({ model: "gpt-5.4", tools: [{ type: "function", function: { name: "Agent" } }], max_output_tokens: 50 }),
      });
      assert.equal(blk.status, 403);
      assert.throws(() => ctx.broker.worker_spawn({
        ticketId: "t1", module: "M1", ownedFiles: ["src/telemetry.ts"], brief: "x", fixtureCmd: "m1", maxUsd: 0.2, maxTurns: 2,
      }));
    },
  });
  assert.equal(solo.meterComplete, true);
  assert.equal(solo.blockedProxyCalls, 1);
  assert.ok(solo.proxyTotalUsd > 0);
  assert.equal(solo.swapReport, null);

  // 2. Hybrid arm spawns M1 worker, accepts, then lead modifies ownedFile (rescued=true), plus worker-swap replay
  const hybWs = makeLead(t, root, "hybrid");
  const hyb = await runOrchestrationCampaign({
    runId: "hyb-1",
    arm: "hybrid",
    capUsd: 2,
    capWallSec: 600,
    leadPath: hybWs.lead,
    stateDir: hybWs.state,
    dbPath: hybWs.dbPath,
    upstreamBaseUrl,
    fixtures,
    swapTicket: { ticketId: "t1", alternateTier: "frontier", fixtureCmd: "m1" },
    workerDriver: async (attempt, workerToken, proxyUrl) => {
      await fetch(proxyUrl + "/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${workerToken}` },
        body: JSON.stringify({ model: attempt.tier === "cheap" ? "gpt-5.4-mini" : "gpt-5.4", max_output_tokens: 100 }),
      }).then(r => r.text());
      writeFileSync(join(attempt.worktreePath, "src/telemetry.ts"), "export const x = 1;\n");
    },
    leadDriver: async ctx => {
      await fetch(ctx.proxy.url + "/v1/responses", {
        method: "POST", headers: {authorization: "Bearer " + ctx.leadToken},
        body: JSON.stringify({model:"gpt-5.4",max_output_tokens:200}),
      }).then(r => r.text());
      ctx.broker.worker_spawn({
        ticketId: "t1", module: "M1", ownedFiles: ["src/telemetry.ts"], brief: "Set x=1", fixtureCmd: "m1", maxUsd: 0.5, maxTurns: 2,
      });
      await ctx.broker.worker_wait({ ticketIds: ["t1"], mode: "all", timeoutSec: 5 });
      const tst = await ctx.broker.worker_test({ ticketId: "t1", testCmd: "m1" });
      assert.equal(tst.exitCode, 0);
      assert.equal(ctx.broker.worker_accept({ ticketId: "t1" }).applied, true);
      // Lead edits accepted file -> recorded as rescued!
      writeFileSync(join(hybWs.lead, "src/telemetry.ts"), "export const x = 1; // lead polished\n");
    },
  });
  assert.equal(hyb.meterComplete, true);
  assert.deepEqual(hyb.rescuedTickets, ["t1"]);
  assert.equal(hyb.proxyCallCount, 2); // Lead and cheap worker. Swap has its own ledger.
  assert.equal(hyb.proxyCalls[1].role, "worker:t1");
  assert.equal(hyb.proxyCalls[1].costUsd, hyb.tickets[0].spentUsd);
  assert.ok(hyb.swapReport !== null);
  assert.equal(hyb.swapReport.proxyCallCount, 1);
  assert.notEqual(hyb.swapReport.runId,hyb.runId);
  assert.equal(hyb.swapReport.proxyCalls[0].role, "worker:t1");
  assert.equal(hyb.swapReport.alternateSpentUsd, hyb.swapReport.proxyTotalUsd);
  assert.ok(hyb.swapReport.alternateSpentUsd > 0);
  assert.equal(hyb.swapReport.alternateTier, "frontier");
  assert.equal(hyb.swapReport.alternateTestExit, 0);
});

test("unmetered roles, direct ledger calls and unresolved tickets cannot produce a complete campaign", async t=>{
  const root = mkdtempSync(join(tmpdir(),"traffic-incomplete-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {lead,state,dbPath}=makeLead(t,root,"hybrid");
  const upstreamBaseUrl = await mockUpstream(t);
  const config = {
    runId:"incomplete",arm:"hybrid",capUsd:1,capWallSec:100,
    leadPath:lead,stateDir:state,dbPath,upstreamBaseUrl,
    fixtures:new Map([["check",async()=>({exitCode:0,stdout:"ok"})]]),
    workerDriver:async attempt=>{
      await attempt.meter("bypass",0.2,async()=>({value:null,actualUsd:0.1}));
      writeFileSync(join(attempt.worktreePath,"src/telemetry.ts"),"updated");
    },
    leadDriver:async ctx=>{
      ctx.broker.worker_spawn({ticketId:"job",module:"M1",ownedFiles:["src/telemetry.ts"],
        fixtureCmd:"check",brief:"update",maxTurns:2,maxUsd:0.2});
      // Return early. The host must drain the worker before reading or closing its ledger.
    },
  };
  const result = await runOrchestrationCampaign(config);
  assert.equal(result.status,"incomplete");
  assert.equal(result.meterComplete,false);
  assert.equal(result.budget.spentUsd,0.1);
  assert.equal(result.budget.reservedUsd,0);
  assert.equal(result.tickets[0].status,"ready");
  assert.ok(result.completionIssues.includes("open_tickets"));
  for (const issue of ["unmetered_worker:job/0","no_measured_lead_call","unreconciled_calls","ledger_total_mismatch"]) {
    assert.ok(result.meterIssues.includes(issue));
  }
  await assert.rejects(runOrchestrationCampaign({...config,runId:"second"}),/fresh ledger/);
});
