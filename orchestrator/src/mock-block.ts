/** Matched, no-spend systems demonstration. None of the simulated totals are benchmark scores. */
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {check,type ProxyCallRecord} from "./budget.js";
import {runOrchestrationCampaign,type CampaignContext} from "./campaign.js";
import {hash} from "./workspace.js";
import {TASKS,brief,fingerprint,fixture,fixtureCmd,implementationPacket,mockProvider,sourcePath,
  starter,taskPacket,type Task} from "./mock-fixture.js";
import {emptyUsage} from "./provider.js";
import type {RateCard} from "./rate-card.js";

const models = {lead:"mock-frontier-v1",frontier:"mock-frontier-v1",cheap:"mock-cheap-v1"};
const rates: RateCard = {
  date:"2026-12-28",
  models:{
    [models.frontier]:{inputMicroPerM:2500000,cacheReadMicroPerM:250000,cacheWriteMicroPerM:2500000,
      outputMicroPerM:15000000,reasoningMicroPerM:15000000},
    [models.cheap]:{inputMicroPerM:750000,cacheReadMicroPerM:75000,cacheWriteMicroPerM:750000,
      outputMicroPerM:4500000,reasoningMicroPerM:4500000},
  },
};
const limits = {capUsd:20,capWallSec:2700};
const arms = ["solo","frontier","hybrid"] as const;
type FixedArm = typeof arms[number];
const workers = TASKS.slice(0,4);
const fixtures = new Map(TASKS.map(task => [fixtureCmd(task),fixture(task)]));

export function armOrder(block: number) {
  check(Number.isSafeInteger(block) && block >= 0, "block must be a nonnegative safe integer");
  const shift = block % arms.length;
  return [...arms.slice(shift),...arms.slice(0,shift)];
}

async function request(url: string, token: string, model: string, input: object) {
  const response = await fetch(url + "/v1/responses", {
    method:"POST", redirect:"error",
    headers:{"content-type":"application/json",authorization:"Bearer "+token},
    body:JSON.stringify({stream:true,model,reasoning:{effort:"fixed"},max_output_tokens:512,
      input}),
  });
  check(response.ok,"mock proxy returned HTTP " + response.status);
  const frames = (await response.text()).trim().split("\n\n").map(frame => JSON.parse(frame.slice(6)));
  check(frames.length === 2 && frames[1].type === "response.completed" &&
    typeof frames[0].delta === "string", "incomplete mock response");
  return String(frames[0].delta);
}

async function runLead(ctx: CampaignContext, lead: string) {
  const {arm,proxy,leadToken,broker} = ctx;
  const ask = (input: object) => request(proxy.url,leadToken,models.lead,input);
  const planned: unknown = JSON.parse(await ask(taskPacket(lead)));
  check(Array.isArray(planned) && JSON.stringify(planned) === JSON.stringify(TASKS.map(brief)), "brief mismatch");
  const checks: {module:string; round:number; exitCode:number}[] = [];

  async function implement(task: Task) {
    let feedback: string | undefined;
    for (const round of [0,1]) {
      const code = await ask(implementationPacket(task,lead,feedback));
      writeFileSync(join(lead,sourcePath(task)),code);
      const test = await fixture(task)(lead);
      checks.push({module:task.module,round,exitCode:test.exitCode});
      if (!test.exitCode) return;
      feedback = test.stdout;
    }
    throw new Error("mock lead repair failed");
  }

  if (arm === "solo") {
    for (const task of TASKS) await implement(task);
    return checks;
  }
  const spawn = (task: Task) => broker.worker_spawn({
    ticketId:task.module,module:task.module,brief:planned[workers.indexOf(task)],
    ownedFiles:[sourcePath(task)],fixtureCmd:fixtureCmd(task),maxTurns:3,maxUsd:0.25,
  });
  async function wait(ticketIds: string[]) {
    const result = await broker.worker_wait({ticketIds,mode:"all",timeoutSec:30});
    check(!result.timedOut,"timed out waiting for "+ticketIds);
  }
  async function review(task: Task) {
    const ref = {ticketId:task.module};
    const testCmd = fixtureCmd(task);
    for (const round of [0,1]) {
      check(broker.worker_status(ref).status === "ready","worker failed "+task.module);
      const diff = broker.worker_diff(ref);
      check(!diff.boundaryViolation && diff.touchedFiles.length === 1 &&
        diff.touchedFiles[0] === sourcePath(task),"worker ownership violation");
      const result = await broker.worker_test({...ref,testCmd});
      checks.push({module:task.module,round,exitCode:result.exitCode});
      if (!result.exitCode) {
        check(broker.worker_accept(ref).applied,"merge conflict");
        return;
      }
      check(!round,"worker repair failed");
      broker.worker_repair({...ref,feedback:result.stdoutTail,failingFixture:testCmd,maxUsd:0.25});
      await wait([task.module]);
    }
  }
  const batch = workers.slice(0,3);
  for (const task of batch) spawn(task);
  await implement(TASKS[4]);
  await wait(batch.map(t => t.module));
  spawn(TASKS[3]);
  for (const task of batch) await review(task);
  await wait(["M4"]);
  await review(TASKS[3]);
  return checks;
}

function totals(calls: ProxyCallRecord[]) {
  const tokens = emptyUsage();
  let microUsd = 0;
  for (const call of calls) {
    for (const key of Object.keys(tokens) as (keyof typeof tokens)[]) tokens[key] += call[key];
    microUsd += Math.round(call.costUsd * 1e6);
  }
  return {calls:calls.length,tokens,simulatedUsd:microUsd/1e6};
}

/** Stable across repeated and rotated blocks. Preserve within-role order and all
 * measured values. Exclude only execution order, identifiers and clock readings. */
export function evidenceHash(report: object) {
  const runtime = new Set(["block","order","runId","callId","tsUtc","elapsedWallSec","evidenceSha256"]);
  return hash(JSON.stringify(report,(key,value) => {
    if (runtime.has(key)) return undefined;
    if (key === "runs" || key === "proxyCalls") {
      const field = key === "runs" ? "arm" : "role";
      return [...value].sort((a,b) => a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0);
    }
    return value;
  }));
}

async function runArm(block: number, arm: FixedArm, upstreamBaseUrl: string) {
  const root = mkdtempSync(join(tmpdir(),"signal-mock-"));
  try {
    const leadPath = join(root,"lead"), stateDir = join(root,"state");
    mkdirSync(join(leadPath,"src"),{recursive:true});
    mkdirSync(stateDir,{mode:0o700});
    for (const [path,contents] of starter) writeFileSync(join(leadPath,path),contents,{flag:"wx"});
    const input = fingerprint(leadPath);
    const taskPacketSha256 = hash(JSON.stringify(taskPacket(leadPath)));
    let tests: Awaited<ReturnType<typeof runLead>> = [];
    const result = await runOrchestrationCampaign({
      arm,runId:"mock-"+block+"-"+arm,models,rateCard:rates,...limits,
      leadPath,stateDir,dbPath:join(stateDir,"meter.db"),upstreamBaseUrl,fixtures,
      swapTicket:arm === "solo" ? undefined : {
        ticketId:"M2",alternateTier:arm === "hybrid" ? "frontier" : "cheap",fixtureCmd:"check-M2",
      },
      async workerDriver(attempt,token,url) {
        const task = workers.find(t => t.module === attempt.module);
        check(task && brief(task) === attempt.brief, "bad worker instructions");
        const code = await request(url,token,models[attempt.tier],
          implementationPacket(task,attempt.worktreePath,attempt.repair?.feedback));
        writeFileSync(join(attempt.worktreePath,sourcePath(task)),code);
      },
      async leadDriver(ctx) { tests = await runLead(ctx,leadPath); },
    });
    const output = fingerprint(leadPath);
    const integrationPass = (await Promise.all(TASKS.map(t => fixture(t)(leadPath)))).every(t => t.exitCode === 0);
    const firstPass = tests.filter(t => t.round === 0 && t.exitCode === 0).length;
    const {proxyCalls,swapReport,tickets,...primary} = result;
    const roles = ["lead",...tickets.map(t => "worker:" + t.id)];
    const byRole = Object.fromEntries(roles.map(role => [role,totals(proxyCalls.filter(c => c.role === role))]));
    const workerPass = tickets.filter(t => t.attempts[0]?.testExit === 0).length;
    return {
      ...primary,starterSha256:input.sha256,taskPacketSha256,output,leadModel:models.lead,
      workerModel:arm === "solo" ? null : arm === "frontier" ? models.frontier : models.cheap,
      integrationPass,tests,firstPassRate:firstPass/TASKS.length,
      workerFirstPassRate:tickets.length ? workerPass/tickets.length : null,
      repairs:tests.filter(t => t.round > 0).length,
      accepted:tickets.filter(t => t.status === "accepted").length,
      tickets:tickets.map(t => {
        const instructions = brief(workers.find(w => w.module === t.module)!);
        check(hash(instructions) === t.briefSha,"ticket brief digest mismatch");
        return {...t,brief:instructions};
      }),
      usage:totals(proxyCalls),byRole,proxyCalls,
      swapReport:swapReport && {...swapReport,usage:totals(swapReport.proxyCalls)},
    };
  } finally {
    rmSync(root,{recursive:true,force:true});
  }
}

export async function runMockBlock(block = 0) {
  const order = armOrder(block);
  const provider = await mockProvider();
  try {
    const runs: Awaited<ReturnType<typeof runArm>>[] = [];
    for (const arm of order) runs.push(await runArm(block,arm,provider.url));
    const starterSha256 = runs[0]!.starterSha256;
    const taskPacketSha256 = runs[0]!.taskPacketSha256;
    const leadRequestSha256 = runs[0]!.proxyCalls[0]!.requestSha256;
    const matchedRequests = runs.every(r => r.taskPacketSha256 === taskPacketSha256 &&
      r.proxyCalls[0]?.role === "lead" && r.proxyCalls[0].requestSha256 === leadRequestSha256);
    const matchedStarters = runs.every(r => r.starterSha256 === starterSha256);
    const matchedOutputs = runs.every(r => r.output.sha256 === runs[0]!.output.sha256);
    const complete = matchedRequests && matchedStarters && matchedOutputs && runs.every(r =>
      r.status === "complete" && r.integrationPass && r.accepted === (r.arm === "solo" ? 0 : workers.length) &&
      (!r.swapReport || (r.swapReport.meterComplete && r.swapReport.alternateTestExit >= 0)));
    const sum = (values:number[]) => values.reduce((acc,n) => acc + Math.round(n*1e6),0)/1e6;
    const report = {
      schemaVersion:1,origin:"mock",block,order,status:complete ? "complete" : "incomplete",
      scope:"Scripted signal-rule fixtures over loopback. Synthetic usage and prices. No SUMO or model-quality score.",
      actualSpendUsd:0,simulatedExperimentUsd:sum(runs.map(r => r.proxyTotalUsd)),
      simulatedSwapUsd:sum(runs.map(r => r.swapReport?.proxyTotalUsd ?? 0)),
      matched:{...limits,starterSha256,matchedStarters,matchedOutputs,matchedRequests,
        taskPacketSha256,leadRequestSha256,
        fixtureSha256:hash(JSON.stringify(TASKS.map(t => t.cases))),
        tooling:"broker-worktree-v1",maxConcurrentWorkers:3,models,reasoning:"fixed",
        rateCard:rates,rateCardSha256:hash(JSON.stringify(rates))},
      runs,
    };
    return {...report,evidenceSha256:evidenceHash(report)};
  } finally {
    await provider.close();
  }
}
