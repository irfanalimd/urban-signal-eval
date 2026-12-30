import {test} from "node:test";
import {strict as assert} from "node:assert";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";

import {Budget} from "../dist/budget.js";
import {Broker} from "../dist/broker.js";

const limits={arm:"hybrid",capUsd:1,capWallSec:600,rateCardDate:"2026-12-28"};

function context(t,arm="hybrid") {
  const root=mkdtempSync(join(tmpdir(),"traffic-broker-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const lead=join(root,"lead"), state=join(root,"private"),file=join(state,"run.db");
  mkdirSync(state);mkdirSync(lead);mkdirSync(join(lead,"src"));
  const git=(...args)=>execFileSync("/usr/bin/git",args,{cwd:lead,encoding:"utf8"});
  git("init","-q");
  writeFileSync(join(lead,"src/types.ts"),"export type Frozen = string;\n");
  writeFileSync(join(lead,"src/telemetry.ts"),"staged\n");
  writeFileSync(join(lead,"src/policy.ts"),"lead-only\n");
  git("add","src");
  writeFileSync(join(lead,"src/telemetry.ts"),"unstaged\n");
  writeFileSync(join(lead,"src/transit.ts"),"untracked\n");
  const budget = new Budget(file,{...limits,arm});
  t.after(()=>budget.close());
  const broker = (driver,fixture=async()=>({exitCode:0,stdout:"OK"})) =>
    new Broker(lead,state,budget,driver,new Map([["check",fixture]]));
  return {lead,state,file,budget,broker,git};
}

function ticket(n,overrides={}) {
  const module="M"+n;
  const file=["","telemetry","transit","topology","safety","policy"][n];
  return {ticketId:"job"+n,module,brief:"Implement "+module,ownedFiles:["src/"+file+".ts"],
    maxUsd:0.2,maxTurns:4,fixtureCmd:"check",...overrides};
}
const ref=n=>({ticketId:"job"+n});
const done=(broker,...nums)=>broker.worker_wait({ticketIds:nums.map(n=>"job"+n),mode:"all",timeoutSec:2});

test("three simultaneous database connections cannot double spend",async t=>{
  const {budget,file}=context(t);
  const workers=["a","b","c"].map(id=>new Worker(new URL("./racer.mjs",import.meta.url),
    {workerData:{id,file,limits}}));
  t.after(()=>Promise.all(workers.map(w=>w.terminate())));
  await Promise.all(workers.map(w=>once(w,"message")));
  const results=await Promise.all(workers.map(async w=>{
    const report=once(w,"message");
    w.postMessage("go");
    return (await report)[0];
  }));
  assert.deepEqual(results.sort(),["USD budget exhausted","reserved","reserved"]);
  assert.equal(budget.status().reservedUsd,1);
  assert.equal(budget.status().remainingUsd,0);
});

test("strict reservations, role-bound settlement, persistence and no rounding loss", t=>{
  const {budget,file}=context(t);
  assert.throws(()=>budget.reserve("a","worker:nonexistent",0.4));
  assert.throws(()=>budget.reserve("a","unknown",0.4));
  assert.throws(()=>budget.reserve("a","lead",0.0000005));
  budget.reserve("a","lead",0.9);
  assert.throws(()=>budget.reserve("b","lead",0.100001));
  assert.throws(()=>budget.settle("a","worker:job1",0.5));
  assert.throws(()=>budget.settle("a","lead",0.900001));
  assert.equal(budget.status().reservedUsd,0.9);
  budget.settle("a","lead",0.6);
  assert.throws(()=>budget.settle("a","lead",0.1));
  assert.throws(()=>budget.reserve("a","lead",0.1));
  const reopened=new Budget(file,limits);
  assert.equal(reopened.status().spentUsd,0.6);
  assert.equal(reopened.status().remainingUsd,0.4);
  reopened.close();
  assert.throws(()=>new Budget(file,{...limits,capUsd:3}));
});

test("detached snapshot sees unstaged and untracked owned files only, preserves lead index",async t=>{
  const {broker,git,lead}=context(t);
  const index=readFileSync(join(lead,".git/index"));
  const b=broker(async attempt=>{
    const {module,worktreePath:path,ownedFiles:[file]}=attempt;
    assert.equal(attempt.tier,"cheap");
    assert.equal(readFileSync(join(path,file),"utf8"),module==="M1"?"unstaged\n":"untracked\n");
    assert.deepEqual(readdirSync(join(path,"src")).sort(),[file.slice(4),"types.ts"]);
    writeFileSync(join(path,file),"updated\n");
    return {assumptions:"works offline"};
  });
  const first=b.worker_spawn(ticket(1));
  b.worker_spawn(ticket(2));
  const gitTree=execFileSync("/usr/bin/git",["rev-parse","HEAD^{tree}"],
     {cwd:first.worktreePath,encoding:"utf8"}).trim();
  assert.equal(gitTree,first.baseTreeSha);
  assert.equal((await done(b,1,2)).timedOut,false);
  assert.equal(b.worker_status(ref(1)).status,"ready");
  assert.equal(b.worker_status(ref(2)).status,"ready");
  const diff=b.worker_diff(ref(1));
  assert.match(diff.patch,/-unstaged\n\+updated/);
  assert.equal(diff.assumptions,"works offline");
  assert.deepEqual(diff.touchedFiles,["src/telemetry.ts"]);
  assert.equal(b.worker_accept(ref(1)).applied,true);
  assert.equal(b.worker_accept(ref(2)).applied,true);
  assert.deepEqual(readFileSync(join(lead,".git/index")),index);
  assert.equal(git("show",":src/telemetry.ts"),"staged\n");
  assert.equal(readFileSync(join(lead,"src/telemetry.ts"),"utf8"),"updated\n");
  assert.throws(()=>b.worker_accept(ref(1)));
});

test("concurrent ticket holds, bounded turns, any/all wait and conservative failure accounting", async t=>{
  const {broker,budget}=context(t);
  const {promise,resolve}=Promise.withResolvers();
  let stale;
  const b=broker(async a=>{
    const {meter, ownedFiles:[file]}=a;
    if (a.module==="M1") {
      stale=meter;
      await meter("callA",0.2,async()=>({actualUsd:0.05,value:null}));
      assert.throws(()=>meter("over",0.1,async()=>{}),/ticket limit/);
      await promise;
    }
    if (a.module==="M2") {
      await meter("callB",0.1,async()=>{throw new Error("unknown outcome");});
    }
    if (a.module==="M3") await promise;
    writeFileSync(join(a.worktreePath,file),"ok\n");
  });
  b.worker_spawn(ticket(1,{maxTurns:1}));
  b.worker_spawn(ticket(2));
  b.worker_spawn(ticket(3));
  assert.equal(b.budget_status().reservedUsd,0.6);
  assert.throws(()=>budget.reserve("lead","lead",0.5));
  assert.throws(()=>b.worker_spawn(ticket(4)),/worker limit/);
  const ids=["job1","job2","job3"];
  const result=await b.worker_wait({ticketIds:ids,mode:"any",timeoutSec:2});
  assert.deepEqual(result.completed,["job2"]);
  assert.deepEqual(result.running,["job1","job3"]);
  assert.equal(b.worker_status(ref(2)).status,"failed");
  assert.equal(b.worker_status(ref(2)).spentUsd,0.1);
  assert.equal((await b.worker_wait({ticketIds:ids,mode:"all",timeoutSec:0})).timedOut,true);
  resolve();
  assert.equal((await done(b,1,2,3)).timedOut,false);
  assert.equal(b.worker_status(ref(1)).status,"ready");
  assert.equal(b.budget_status().reservedUsd,0);
  assert.equal(b.budget_status().spentUsd,0.15);
  assert.throws(()=>stale("late",0.1,async()=>{}),/expired attempt/);
});

test("role, arm, module, path and concurrent ownership boundaries",async t=>{
  const solo=context(t,"solo").broker(async()=>{});
  assert.throws(()=>solo.worker_spawn(ticket(1)));
  const fixed=context(t,"frontier").broker(async()=>{});
  for(const bad of [ticket(5),ticket(1,{tier:"cheap"}),ticket(1,{ticketId:"../escape"}),
    ...["src/types.ts","src/../../file.ts","src/policy.ts","/src/telemetry.ts","src/telemetry.d.ts"]
      .map(file=>ticket(1,{ownedFiles:[file]}))]) assert.throws(()=>fixed.worker_spawn(bad));
  assert.equal(fixed.budget_status().reservedUsd,0);
  const free=context(t,"free-routing").broker(async()=>{});
  free.worker_spawn(ticket(5,{tier:"cheap"}));
  assert.throws(()=>free.worker_spawn(ticket(5,{ticketId:"other"})),/overlapping ownership/);
  await done(free,5);
  assert.equal(free.worker_discard(ref(5)).discarded,true);
});

test("symlinks, immutable type edits and additions outside owned files fail closed",async t=>{
  const {lead,broker}=context(t);
  const b=broker(async ({worktreePath:p,module})=>{
    if(module==="M1") writeFileSync(join(p,"src/types.ts"),"changed\n");
    if(module==="M2") writeFileSync(join(p,"src/policy.ts"),"escaped\n");
    if(module==="M3") symlinkSync(join(lead,"src/policy.ts"),join(p,"src/topology.ts"));
  });
  for(const n of [1,2,3]) b.worker_spawn(ticket(n));
  await done(b,1,2,3);
  for(const n of [1,2,3]){
    const diff=b.worker_diff(ref(n));
    assert.equal(diff.boundaryViolation,true);
    assert.equal(diff.patch,"");
    assert.throws(()=>b.worker_accept(ref(n)));
    b.worker_discard(ref(n));
  }
  symlinkSync("policy.ts",join(lead,"src/safety.ts"));
  assert.throws(()=>b.worker_spawn(ticket(4)));
  assert.equal(readFileSync(join(lead,"src/policy.ts"),"utf8"),"lead-only\n");
});

test("conflict prevents partial writes and changed worker output cannot replace reviewed patch",async t=>{
  const {lead,broker}=context(t);
  const b=broker(async a=>{
    for(const file of a.ownedFiles) writeFileSync(join(a.worktreePath,file),"new\n");
  });
  b.worker_spawn(ticket(1,{ownedFiles:["src/telemetry.ts","src/telemetry-helper.ts"]}));
  const second=b.worker_spawn(ticket(2));
  await done(b,1,2);
  writeFileSync(join(lead,"src/telemetry-helper.ts"),"lead edit\n");
  assert.deepEqual(b.worker_accept(ref(1)),{applied:false,appliedCommitSha:null,
    conflictFiles:["src/telemetry-helper.ts"]});
  assert.equal(readFileSync(join(lead,"src/telemetry.ts"),"utf8"),"unstaged\n");
  writeFileSync(join(second.worktreePath,"src/transit.ts"),"late\n");
  assert.throws(()=>b.worker_accept(ref(2)),/changed after review/);
  assert.equal(readFileSync(join(lead,"src/transit.ts"),"utf8"),"untracked\n");
});

test("fixture allowlist and two bounded repairs preserve the worktree",async t=>{
  const {broker}=context(t);
  const b=broker(async ({worktreePath,round,repair})=>{
    const file=join(worktreePath,"src/telemetry.ts");
    if(round){
      assert.equal(repair.feedback,"repair feedback");
      assert.equal(readFileSync(file,"utf8"),String(round-1));
    }
    writeFileSync(file,String(round));
  },async path=>({exitCode:readFileSync(join(path,"src/telemetry.ts"),"utf8")==="2"?0:1,stdout:"x".repeat(9000)}));
  b.worker_spawn(ticket(1));
  const repair={...ref(1),feedback:"repair feedback",failingFixture:"check",maxUsd:0.3};
  for(const round of [0,1,2]){
    await done(b,1);
    await assert.rejects(()=>b.worker_test({...ref(1),testCmd:"arbitrary command"}));
    const report=await b.worker_test({...ref(1),testCmd:"check"});
    assert.equal(report.exitCode,round===2?0:1);
    assert.equal(report.stdoutTail.length,8192);
    if(round<2) assert.equal(b.worker_repair(repair).repairRound,round+1);
  }
  assert.throws(()=>b.worker_repair(repair),/repair or turn limit/);
  assert.equal(b.budget_status().reservedUsd,0);
  assert.equal(b.worker_accept(ref(1)).applied,true);
});

test("failed tests, out-of-band edits and worker-role tools cannot be accepted as reviewed changes", async t=>{
  const {broker,budget} = context(t);
  const b = broker(async a=>{ writeFileSync(join(a.worktreePath,a.ownedFiles[0]),"worker"); },
    async()=>({exitCode:1,stdout:"bad"}));
  const run = b.worker_spawn(ticket(1));
  await done(b,1);
  assert.equal((await b.worker_test({...ref(1),testCmd:"check"})).exitCode,1);
  assert.throws(()=>b.worker_accept(ref(1)),/failing fixture/);
  writeFileSync(join(run.worktreePath,"src/telemetry.ts"),"edited");
  assert.throws(()=>b.worker_repair({...ref(1),feedback:"fix",failingFixture:"check",maxUsd:0.1}),/unreviewed patch/);
  assert.equal(b.worker_status(ref(1)).repairRound,0);
  assert.equal(budget.status().reservedUsd,0);
  await assert.rejects(b.toolsFor("worker:job1")("worker_discard",ref(1)),/forbidden/);
  await assert.rejects(b.toolsFor("lead")("worker_status",{...ref(1),role:"lead"}),/unexpected/);
  assert.throws(()=>b.worker_status(ref(2)),/unknown ticket/);
  b.worker_discard(ref(1));
  assert.equal(b.worker_status(ref(1)).status,"discarded");
  assert.throws(()=>b.worker_discard(ref(1)),/not reviewable/);
});

test("a proxy receipt and reservation settlement roll back together on inconsistent billing",t=>{
  const {budget} = context(t);
  budget.reserve("a","lead",0.2);
  const receipt = {
    callId:"a",requestSha256:"hash",role:"lead",runId:"r",model:"mock",inputTok:1,outputTok:1,cacheReadTok:0,cacheWriteTok:0,
    reasoningTok:0,costUsd:0.1,measuredUsd:0.1,ceilingUsd:0.3,outcome:"measured",round:null,
    tsUtc:"now",blockedNativeTool:false,
  };
  assert.throws(()=>budget.recordProxyCall(receipt),/wrong ceiling/);
  assert.equal(budget.status().reservedUsd,0.2);
  assert.equal(budget.status().spentUsd,0);
  assert.equal(budget.listProxyCalls().length,0);
  budget.recordProxyCall({...receipt,ceilingUsd:0.2});
  assert.equal(budget.status().reservedUsd,0);
  assert.equal(budget.status().spentUsd,0.1);
  assert.deepEqual(budget.meteringIssues("r"),[]);
  assert.throws(()=>budget.startCampaign("r","hash"),/fresh ledger/);
});

test("worker can create and edit owned test/*.mjs files across snapshot and accept", async t => {
  const { broker, lead } = context(t);
  mkdirSync(join(lead, "test"), { recursive: true });
  writeFileSync(join(lead, "test/telemetry.test.mjs"), "export const v = 1;\n");
  const b = broker(async attempt => {
    writeFileSync(join(attempt.worktreePath, "src/telemetry.ts"), "updated\n");
    writeFileSync(join(attempt.worktreePath, "test/telemetry.test.mjs"), "export const v = 2;\n");
  });
  b.worker_spawn(ticket(1, { ownedFiles: ["src/telemetry.ts", "test/telemetry.test.mjs"] }));
  await done(b, 1);
  assert.equal(b.worker_status(ref(1)).status, "ready");
  assert.equal(b.worker_accept(ref(1)).applied, true);
  assert.equal(readFileSync(join(lead, "test/telemetry.test.mjs"), "utf8"), "export const v = 2;\n");
});
