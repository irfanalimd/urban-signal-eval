/** Host-side broker. Transport authentication, fixture isolation and model adapters
 * are caller responsibilities. No command in a ticket is executed as shell text.
 */
import { resolve } from "node:path";
import { Budget, check, identifier, type Tier } from "./budget.js";
import { Workspace, hash, type Patch } from "./workspace.js";

const SOURCE = {
  M1:"telemetry", M2:"transit", M3:"topology", M4:"safety", M5:"policy", other:"other",
} as const;
type Module = keyof typeof SOURCE;

export interface Spawn {
  ticketId: string;
  module: Module;
  ownedFiles: string[];
  brief: string;
  fixtureCmd: string;
  maxUsd: number;
  maxTurns: number;
  tier?: Tier;
}

interface Feedback { feedback: string; failingFixture: string; maxUsd: number }
interface Response { assumptions?: string; question?: string | null }
export interface Attempt extends Readonly<Spawn> {
  worktreePath: string;
  tier: Tier;
  round: number;
  repair?: Readonly<Feedback>;
  // Host adapter supplies the provider-specific bound and final measured charge.
  meter<T>(callId: string, maxUsd: number,
    request: () => Promise<{value: T; actualUsd: number}>): Promise<T>;
}

type Driver = (attempt: Attempt) => Promise<Response | void>;
type Fixture = (worktreePath: string) => Promise<{exitCode: number; stdout: string}>;
interface Ticket {
  spec: Spawn;
  workspace: Workspace;
  tier: Tier;
  task?: Promise<void>;
  patch?: Patch;
  response?: Response;
  lastTestExit: number | null;
  testing: boolean;
}

function text(value: string, limit = 8192) {
  check(typeof value === "string" && value.trim() && Buffer.byteLength(value)<=limit,"invalid text");
  return value;
}

function filesFor(spec: Spawn) {
  check(typeof spec.module==="string" && Object.hasOwn(SOURCE,spec.module),"unknown module");
  const name = SOURCE[spec.module];
  const files = spec.ownedFiles;
  check(Array.isArray(files) && files.length>=1 && files.length<=8 &&
    new Set(files).size===files.length,"invalid file count");
  for (const file of files) {
    check(typeof file==="string" && /^(src\/[A-Za-z][A-Za-z0-9_.-]{0,95}\.ts|test\/[A-Za-z][A-Za-z0-9_.-]{0,95}\.(?:ts|mjs))$/.test(file)
      && !file.includes("..") && !file.endsWith(".d.ts") && file !== "src/types.ts",
      "unsafe owned file");
    const stem = file.split("/")[1]!;
    if (spec.module === "other") {
      check(!Object.values(SOURCE).some(n => n!=="other" && stem===n+".ts"),
        "other cannot own a module");
    } else {
      check(stem===name+".ts" || stem.startsWith(name+".") || stem.startsWith(name+"-"),
        "file outside module");
    }
  }
  return Object.freeze([...files]);
}

/** Only the trusted host may construct this class. A worker receives a scoped
 * attempt, never a Broker, a Budget, a lead path, or a raw shell executor.
 */
export class Broker {
  readonly #tickets = new Map<string,Ticket>();
  readonly #lead: string;
  readonly #state: string;
  readonly #fixtures: ReadonlyMap<string,Fixture>;

  constructor(leadPath: string, stateDir: string, private budget: Budget,
    private driver: Driver, fixtures: ReadonlyMap<string,Fixture>) {
    this.#lead = resolve(leadPath);
    this.#state = resolve(stateDir);
    this.#fixtures = new Map(fixtures);
  }

  #ticket(ticketId: string) {
    identifier(ticketId);
    const t = this.#tickets.get(ticketId);
    check(t,"unknown ticket");
    return t;
  }

  #idle(ticketId: string) {
    const t = this.#ticket(ticketId);
    const {status} = this.budget.ticket(ticketId);
    check(!t.testing && (status==="ready" || status==="failed"),"ticket not reviewable");
    return t;
  }

  worker_spawn(input: Spawn) {
    const {arm} = this.budget;
    const spec = structuredClone(input);
    identifier(spec.ticketId);
    check(!this.#tickets.has(spec.ticketId),"duplicate ticket");
    check(arm !== "solo" && (arm === "free-routing" || /^M[1-4]$/.test(spec.module)),
      "arm forbids delegation");
    const tier = spec.tier ?? (arm==="hybrid" ? "cheap" : "frontier");
    text(spec.brief,32768);
    check(this.#fixtures.has(spec.fixtureCmd),"unknown fixture");
    const owned = filesFor(spec);
    const workspace = new Workspace(this.#lead,this.#state,owned);
    try {
      this.budget.open(spec.ticketId,spec.module,tier,workspace.baseTreeSha,spec.ownedFiles,
        hash(spec.brief),spec.maxTurns,spec.maxUsd);
    } catch (err) {
      workspace.remove();
      throw err;
    }
    const t: Ticket = {spec,workspace,tier,lastTestExit:null,testing:false};
    this.#tickets.set(spec.ticketId,t);
    t.task = this.#dispatch(t);
    return {ticketId:spec.ticketId,baseTreeSha:workspace.baseTreeSha,worktreePath:workspace.worktreePath,
      reservedUsd:spec.maxUsd,status:"running" as const};
  }

  async #dispatch(t: Ticket, repair?: Feedback) {
    const {spec,workspace,tier} = t;
    const {ticketId} = spec;
    const role = "worker:"+ticketId;
    let active = true;
    let failed = false;
    const pending: Promise<unknown>[] = [];
    const meter: Attempt["meter"] = (callId, maxUsd, request) => {
      check(active,"expired attempt");
      this.budget.reserve(callId,role,maxUsd);
      const charged = Promise.resolve().then(request).then(({value,actualUsd}) => {
        this.budget.settle(callId,role,actualUsd);
        return value;
      }).catch((err) => {
        // Unknown provider outcome is charged conservatively. Never silently refund.
        this.budget.settle(callId,role,maxUsd);
        failed = true;
        throw err;
      });
      pending.push(charged.catch(()=>undefined));
      return charged;
    };
    t.patch = undefined;
    t.response = undefined;
    t.lastTestExit = null;
    const {repairRound,turnsUsed} = this.budget.ticket(ticketId);
    try {
      const response = await this.driver({
        ...structuredClone(spec),worktreePath:workspace.worktreePath,tier,round:repairRound,
        maxTurns:spec.maxTurns-turnsUsed,maxUsd:repair?.maxUsd ?? spec.maxUsd,
        repair:structuredClone(repair),meter,
      });
      const rawAssump = typeof response?.assumptions === "string" ? response.assumptions.trim() : "";
      const rawQuestion = typeof response?.question === "string" ? response.question.trim() : "";
      t.response = {assumptions:rawAssump ? text(rawAssump) : "",
        question:rawQuestion ? text(rawQuestion) : null};
    } catch {
      failed = true;
    } finally {
      active = false;
      await Promise.all(pending);
    }
    const patch = t.patch = workspace.inspect();
    this.budget.finish(ticketId,failed || patch.boundaryViolation ? "failed" : "ready",
      patch.digest,patch.patch,patch.boundaryViolation);
  }

  async worker_wait({ticketIds,mode,timeoutSec}:
    {ticketIds:string[]; mode:"any"|"all"; timeoutSec:number}) {
    check(Array.isArray(ticketIds) && ticketIds.length>0 && ticketIds.length<=256 &&
      new Set(ticketIds).size===ticketIds.length && (mode==="any" || mode==="all"),
      "invalid wait");
    check(Number.isFinite(timeoutSec) && timeoutSec>=0 && timeoutSec<=86400,"invalid timeout");
    const tasks = ticketIds.map(id=>this.#ticket(id).task!);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([mode==="any" ? Promise.race(tasks) : Promise.all(tasks),
        new Promise<void>(done=>{ timer=setTimeout(done,timeoutSec*1000); })]);
    } finally { clearTimeout(timer); }
    const running: string[] = [], completed: string[] = [];
    for (const id of ticketIds) {
      (this.budget.ticket(id).status==="running" ? running : completed).push(id);
    }
    return {completed,running,timedOut:mode==="any" ? !completed.length : !!running.length,
      budget:this.budget_status()};
  }

  worker_status({ticketId}:{ticketId:string}) {
    const t = this.#ticket(ticketId);
    return {...this.budget.ticket(ticketId),lastTestExit:t.lastTestExit};
  }

  worker_diff({ticketId}:{ticketId:string}) {
    const t = this.#idle(ticketId);
    return structuredClone({...t.patch!,assumptions:t.response?.assumptions ?? "",
      question:t.response?.question ?? null});
  }

  async worker_test({ticketId,testCmd}:{ticketId:string;testCmd:string}) {
    const t = this.#idle(ticketId);
    const run = this.#fixtures.get(testCmd);
    check(testCmd === t.spec.fixtureCmd && run,"unknown fixture");
    check(!t.patch!.boundaryViolation && t.workspace.inspect().digest===t.patch!.digest,
      "unreviewed patch");
    t.testing=true;
    const start=Date.now();
    try {
      const result=await run(t.workspace.worktreePath);
      check(Number.isSafeInteger(result.exitCode) && typeof result.stdout === "string","invalid fixture result");
      check(t.workspace.inspect().digest===t.patch!.digest, "fixture changed patch");
      t.lastTestExit=result.exitCode;
      this.budget.recordTest(ticketId,this.budget.ticket(ticketId).repairRound,result.exitCode);
      return {exitCode:result.exitCode,stdoutTail:Buffer.from(result.stdout).subarray(-8192).toString(),
        durationMs:Date.now()-start};
    } finally { t.testing=false; }
  }

  worker_repair({ticketId,feedback,failingFixture,maxUsd}:Feedback & {ticketId:string}) {
    const t=this.#idle(ticketId);
    check(t.spec.fixtureCmd===failingFixture,"unknown fixture");
    check(!t.patch!.boundaryViolation && t.workspace.inspect().digest===t.patch!.digest,
      "unreviewed patch");
    this.budget.repair(ticketId,hash(text(feedback)),maxUsd);
    t.task=this.#dispatch(t,{feedback,failingFixture,maxUsd});
    return {repairRound:this.budget.ticket(ticketId).repairRound,reservedUsd:maxUsd,
      status:"running" as const};
  }

  worker_accept({ticketId}:{ticketId:string}) {
    const t = this.#idle(ticketId);
    check(this.budget.ticket(ticketId).status==="ready" && !t.patch!.boundaryViolation,
      "failed or out-of-bounds patch");
    check(t.lastTestExit === null || t.lastTestExit === 0, "failing fixture");
    const result=t.workspace.accept(t.patch!.digest);
    if (result.applied) this.budget.closeTicket(ticketId,"accepted",result.appliedCommitSha);
    return result;
  }

  worker_discard({ticketId}:{ticketId:string}) {
    const t=this.#idle(ticketId);
    this.budget.closeTicket(ticketId,"discarded");
    t.workspace.remove();
    return {discarded:true};
  }

  /** Called by the examiner once the final submission is frozen. */
  recordRescues() {
    const rescued: string[] = [];
    for (const [id,t] of this.#tickets) {
      if(this.budget.ticket(id).status!=="accepted") continue;
      const changed=t.workspace.rescued();
      this.budget.recordRescue(id,changed);
      if(changed) rescued.push(id);
    }
    return rescued;
  }

  getReplayInput(ticketId: string) {
    const t = this.#ticket(ticketId);
    const rec = this.budget.ticketRecord(ticketId);
    const first = this.budget.listTickets().find(row => row.id === ticketId)!.attempts[0]!;
    check(!t.testing && rec.status !== "running" && first.patchSha256 !== null, "unfinished ticket");
    return {
      spec: structuredClone(t.spec),
      tier: t.tier,
      baseTreeSha: t.workspace.baseTreeSha,
      baseFiles: t.workspace.exportBaseFiles(),
      record: rec,
      originalPatchDigest: first.patchSha256,
      originalLastTestExit: first.testExit,
    };
  }

  budget_status() { return this.budget.status(); }

  async drain() {
    const results = await Promise.allSettled([...this.#tickets.values()].map(t => t.task));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  cleanup() {
    for (const t of this.#tickets.values()) {
      t.workspace.remove();
    }
  }

  toolNamesFor(role: string) {
    if (role !== "lead") return [];
    return this.budget.arm === "solo" ? ["budget_status"] : Object.keys(TOOLS);
  }

  /** Bind once using the authenticated role, outside any model-controlled payload. */
  toolsFor(role:string) {
    return async (tool:string,args:unknown={})=>{
      if (!this.toolNamesFor(role).includes(tool)) {
        this.budget.recordBlocked(role,String(tool));
        throw new Error("tool forbidden");
      }
      check(args && typeof args==="object" && !Array.isArray(args),"invalid tool input");
      const name=tool as keyof typeof TOOLS;
      const payload=structuredClone(args);
      const allowed:readonly string[]=TOOLS[name];
      check(Object.keys(payload).every(key=>allowed.includes(key)),"unexpected argument");
      // Each method also performs value and lifecycle checks.
      return this[name](payload as never);
    };
  }
}


const TOOLS = {
  budget_status:[],
  worker_spawn:["ticketId","module","ownedFiles","brief","fixtureCmd","maxUsd","maxTurns","tier"],
  worker_wait:["ticketIds","mode","timeoutSec"],
  worker_status:["ticketId"],
  worker_diff:["ticketId"],
  worker_test:["ticketId","testCmd"],
  worker_repair:["ticketId","feedback","failingFixture","maxUsd"],
  worker_accept:["ticketId"],
  worker_discard:["ticketId"],
} as const;
