import {test} from "node:test";
import {strict as assert} from "node:assert";
import {execFileSync,spawnSync} from "node:child_process";
import {mkdtempSync,readFileSync,rmSync,statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {armOrder,evidenceHash,runMockBlock} from "../dist/mock-block.js";
import {hash} from "../dist/workspace.js";
import {priceUsageUsd} from "../dist/rate-card.js";

const cli = fileURLToPath(new URL("../dist/demo.js", import.meta.url));
const micros = n => Math.round(n * 1e6);

test("CLI emits a matched no-spend block, including first-pass evidence and separately metered swaps",async t=>{
  const root = mkdtempSync(join(tmpdir(),"signal-cli-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const out = join(root,"block.json");
  const options = {cwd:root,encoding:"utf8",env:{PATH:"/usr/bin:/bin",TMPDIR:root}};
  const args = ["--disable-warning=ExperimentalWarning",cli,"--block","1","--out",out];
  assert.equal(execFileSync(process.execPath,args,options),"");
  assert.equal(statSync(out).mode & 0o777,0o600);
  const raw = readFileSync(out,"utf8");
  assert.ok(!raw.includes(root) && !raw.includes("Bearer ") && !raw.includes("127.0.0.1"));
  const report = JSON.parse(raw);
  assert.equal(report.schemaVersion,1);
  assert.equal(report.origin,"mock");
  assert.equal(report.actualSpendUsd,0);
  assert.equal(report.status,"complete");
  assert.deepEqual(report.order,["frontier","hybrid","solo"]);
  assert.deepEqual(report.runs.map(r=>r.arm),report.order);
  assert.equal(new Set(report.runs.map(r=>r.runId)).size,3);
  assert.ok(report.matched.matchedStarters && report.matched.matchedOutputs);
  assert.equal(report.matched.matchedRequests,true);
  assert.equal(report.matched.rateCardSha256,hash(JSON.stringify(report.matched.rateCard)));
  assert.equal(micros(report.simulatedExperimentUsd),
    report.runs.reduce((total,r)=>total+micros(r.proxyTotalUsd),0));
  assert.equal(micros(report.simulatedSwapUsd),
    report.runs.reduce((total,r)=>total+micros(r.swapReport?.proxyTotalUsd ?? 0),0));
  for (const run of report.runs) {
    const solo = run.arm==="solo";
    assert.equal(run.starterSha256,report.matched.starterSha256);
    assert.equal(run.output.sha256,hash(JSON.stringify(run.output.files)));
    assert.notEqual(run.output.sha256,run.starterSha256);
    assert.equal(run.output.sha256,report.runs[0].output.sha256);
    assert.equal(run.budget.capUsd,report.matched.capUsd);
    assert.equal(run.budget.capWallSec,report.matched.capWallSec);
    assert.equal(run.budget.spentUsd,run.proxyTotalUsd);
    assert.equal(run.usage.simulatedUsd,run.proxyTotalUsd);
    assert.equal(run.budget.reservedUsd,0);
    assert.equal(run.meterComplete,true);
    assert.equal(run.integrationPass,true);
    assert.equal(run.accepted,solo?0:4);
    assert.equal(run.firstPassRate,0.8);
    assert.equal(run.repairs,1);
    assert.equal(run.workerFirstPassRate,solo?null:0.75);
    assert.equal(run.byRole.lead.calls,solo?7:2);
    assert.equal(run.proxyCalls.length,7);
    assert.equal(run.proxyCalls[0].requestSha256,report.matched.leadRequestSha256);
    assert.equal(run.taskPacketSha256,report.matched.taskPacketSha256);
    for (const call of run.proxyCalls) {
      assert.equal(call.runId,run.runId);
      assert.equal(call.outcome,"measured");
      assert.equal(call.model,call.role==="lead"?run.leadModel:run.workerModel);
      assert.equal(call.costUsd,priceUsageUsd(report.matched.rateCard,call.model,call).usd);
      assert.equal(call.costUsd,call.measuredUsd);
      assert.ok(call.costUsd<=call.ceilingUsd);
    }
    for (const ticket of run.tickets) {
      assert.equal(hash(ticket.brief),ticket.briefSha);
      assert.equal(ticket.spentUsd,run.byRole["worker:"+ticket.id].simulatedUsd);
      assert.equal(ticket.status,"accepted");
      assert.equal(ticket.attempts.at(-1).testExit,0);
      assert.equal(ticket.rescued,0);
    }
    if (solo) {
      assert.equal(run.swapReport,null);
      continue;
    }
    const swap = run.swapReport;
    const m2 = run.tickets.find(t=>t.id==="M2");
    assert.deepEqual(m2.attempts.map(a=>a.testExit),[1,0]);
    assert.equal(swap.originalPatchDigest,m2.attempts[0].patchSha256);
    assert.equal(swap.originalLastTestExit,1);
    assert.equal(swap.baseTreeSha,m2.base);
    assert.equal(swap.briefSha256,m2.briefSha);
    assert.notEqual(swap.alternateTier,swap.originalTier);
    assert.equal(swap.alternateTestExit,1);
    assert.equal(swap.meterComplete,true);
    assert.equal(swap.alternateSpentUsd,swap.proxyTotalUsd);
    assert.equal(swap.proxyCalls[0].role,"worker:M2");
    assert.notEqual(swap.runId,run.runId);
  }
  // Repeat in another order. Wall times, event timestamps and HTTP call IDs are intentionally fresh.
  const repeated = await runMockBlock(0);
  assert.equal(evidenceHash(report),report.evidenceSha256);
  assert.equal(repeated.evidenceSha256,report.evidenceSha256);
  assert.notEqual(evidenceHash({...report,actualSpendUsd:1}),report.evidenceSha256);
  for (const run of repeated.runs) {
    const first = report.runs.find(r=>r.arm===run.arm);
    assert.deepEqual(run.output,first.output);
    assert.deepEqual(run.tickets,first.tickets);
    assert.deepEqual(run.byRole,first.byRole);
  }
  const duplicate = spawnSync(process.execPath,args,options);
  assert.equal(duplicate.status,1);
  assert.match(duplicate.stderr,/EEXIST/);
  assert.equal(readFileSync(out,"utf8"),raw);
});

test("block order rotates without changing the comparison and malformed flags fail",()=>{
  assert.deepEqual(armOrder(2),["hybrid","solo","frontier"]);
  assert.deepEqual(armOrder(3),armOrder(0));
  assert.throws(()=>armOrder(-1));
  const failure = spawnSync(process.execPath,["--disable-warning=ExperimentalWarning",cli,"--block","1.5"],{encoding:"utf8"});
  assert.equal(failure.status,1);
  assert.equal(JSON.parse(failure.stderr).status,"error");
  assert.equal(failure.stdout,"");
});
