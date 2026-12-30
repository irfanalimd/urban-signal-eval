import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export type Arm = "solo" | "frontier" | "hybrid" | "free-routing";
export type Tier = "frontier" | "cheap";
export interface Limits {
  arm: Arm;
  capUsd: number;
  capWallSec: number;
  rateCardDate: string;
}

export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

function units(usd: number, zero = false) {
  // No floating-point accumulation. Refuse sub-microdollar amounts instead of rounding down.
  const n = Math.round(usd * 1e6);
  check(Number.isSafeInteger(n) && n / 1e6 === usd && (zero ? n >= 0 : n > 0), "invalid USD");
  return n;
}

export function identifier(id: string) {
  check(typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id), "invalid ID");
}

interface RunRow {
  arm: Arm; cap: number; wall: number; rates: string;
  started: number; spent: number; reserved: number;
}
interface TicketRow {
  status: string; turns: number; spent: number; started: number;
  round: number; turns_max: number; held: number;
}
export type MeterOutcome = "measured" | "request_blocked" | "missing_usage" |
  "invalid_response" | "upstream_error" | "over_ceiling" | "model_mismatch";
export interface ProxyCallRecord {
  callId: string;
  requestSha256: string;
  runId: string;
  role: string;
  model: string;
  inputTok: number;
  cacheReadTok: number;
  cacheWriteTok: number;
  outputTok: number;
  reasoningTok: number;
  costUsd: number;
  ceilingUsd: number;
  measuredUsd: number | null;
  outcome: MeterOutcome;
  round: number | null;
  blockedNativeTool: boolean;
  tsUtc: string;
}

export interface TicketRecord {
  id: string;
  module: string;
  tier: Tier;
  base: string;
  owned: string[];
  briefSha: string;
  turnsMax: number;
  round: number;
  turns: number;
  status: string;
  spentUsd: number;
  rescued: number | null;
}

interface CallRow { ticket: string | null; ceiling: number }
type Bind = number | string | null;

/** One SQLite file per run. Only the trusted adapter owns this object.
 * A worker's held budget is part of, never in addition to, run.reserved.
 */
export class Budget {
  readonly #db: DatabaseSync;
  readonly arm: Arm;

  constructor(file: string, limits: Limits) {
    const {arm, capWallSec, rateCardDate} = limits;
    const cap = units(limits.capUsd);
    check(["solo","frontier","hybrid","free-routing"].includes(arm), "unknown arm");
    check(Number.isSafeInteger(capWallSec) && capWallSec > 0, "bad wall cap");
    check(/^\d{4}-\d{2}-\d{2}$/.test(rateCardDate), "bad rate card date");
    this.arm = arm;
    if (file !== ":memory:") {
      const fd = openSync(file,constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,0o600);
      try {
        const stat=fstatSync(fd);
        check(stat.isFile() && stat.nlink===1 && !(stat.mode & 0o077),"expected private ledger");
      } finally { closeSync(fd); }
    }
    const db = this.#db = new DatabaseSync(file);
    try {
      db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS run(
          id INTEGER PRIMARY KEY CHECK(id=1), arm TEXT, cap INTEGER, wall INTEGER, rates TEXT,
          started INTEGER, spent INTEGER DEFAULT 0, reserved INTEGER DEFAULT 0,
          CHECK(spent>=0 AND reserved>=0 AND spent+reserved<=cap)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS tickets(
          id TEXT PRIMARY KEY, module TEXT, tier TEXT, base TEXT, owned TEXT, brief_sha TEXT,
          turns_max INTEGER, started INTEGER, round INTEGER DEFAULT 0, turns INTEGER DEFAULT 0,
          status TEXT DEFAULT 'running', spent INTEGER DEFAULT 0, held INTEGER,
          accepted_commit TEXT, rescued INTEGER,
          CHECK(held>=0 AND spent>=0 AND turns<=turns_max AND round BETWEEN 0 AND 2)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS attempts(
          ticket TEXT REFERENCES tickets(id), round INTEGER, cap INTEGER, brief_sha TEXT,
          patch_sha TEXT, patch TEXT, violation INTEGER, result TEXT, test_exit INTEGER,
          PRIMARY KEY(ticket,round)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS blocked_tools(
          role TEXT, tool TEXT, created INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS calls(
          id TEXT PRIMARY KEY, role TEXT, ticket TEXT REFERENCES tickets(id),
          ceiling INTEGER, actual INTEGER, created INTEGER,
          CHECK(ceiling>0 AND (actual IS NULL OR actual BETWEEN 0 AND ceiling))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS proxy_calls(
          call_id TEXT PRIMARY KEY, run_id TEXT, role TEXT, model TEXT,
          input_tok INTEGER, cache_read_tok INTEGER, cache_write_tok INTEGER,
          output_tok INTEGER, reasoning_tok INTEGER, cost_usd REAL,
          blocked_native_tool INTEGER, ts_utc TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS proxy_audit(
          call_id TEXT PRIMARY KEY REFERENCES proxy_calls(call_id), outcome TEXT NOT NULL,
          ceiling INTEGER NOT NULL, measured INTEGER, round INTEGER, request_sha TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS campaign(
          id INTEGER PRIMARY KEY CHECK(id=1), run_id TEXT NOT NULL, rate_card_sha TEXT NOT NULL
        ) STRICT;
      `);
      this.#run("INSERT OR IGNORE INTO run(id,arm,cap,wall,rates,started) VALUES(1,?,?,?,?,?)",
        arm,cap,capWallSec,rateCardDate,Date.now());
      const row = this.#one<RunRow>("SELECT * FROM run");
      check(row.arm === arm && row.cap === cap && row.wall === capWallSec && row.rates === rateCardDate,
        "run configuration mismatch");
    } catch (err) {
      db.close();
      throw err;
    }
  }

  #run(sql: string, ...params: Bind[]) {
    return this.#db.prepare(sql).run(...params);
  }

  #one<T>(sql: string, ...params: Bind[]) {
    const row = this.#db.prepare(sql).get(...params);
    check(row, "unknown ledger record");
    return row as T;
  }

  #transaction(fn: () => void) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  status() {
    const r = this.#one<RunRow>("SELECT * FROM run");
    return {
      capUsd: r.cap / 1e6, spentUsd: r.spent / 1e6, reservedUsd: r.reserved / 1e6,
      remainingUsd: (r.cap - r.spent - r.reserved) / 1e6,
      elapsedWallSec: (Date.now() - r.started) / 1e3,
      capWallSec: r.wall, rateCardDate: r.rates,
    };
  }

  /** Campaigns never inherit a previous run's partially consumed ledger. */
  startCampaign(runId: string, rateCardSha: string) {
    identifier(runId);
    this.#transaction(() => {
      const {used} = this.#one<{used:number}>(`SELECT EXISTS(SELECT 1 FROM campaign)
        OR EXISTS(SELECT 1 FROM tickets) OR EXISTS(SELECT 1 FROM calls)
        OR EXISTS(SELECT 1 FROM proxy_calls) OR EXISTS(SELECT 1 FROM blocked_tools) AS used`);
      check(!used, "campaign requires a fresh ledger");
      this.#run("INSERT INTO campaign VALUES (1,?,?)", runId, rateCardSha);
    });
  }

  /** Every dispatched call, including $0 calls, must have a matching provider receipt. */
  meteringIssues(runId: string) {
    const issues: string[] = [];
    const {gaps} = this.#one<{gaps:number}>(`SELECT count(*) AS gaps FROM calls c
      LEFT JOIN proxy_calls p ON p.call_id=c.id LEFT JOIN proxy_audit a ON a.call_id=c.id
      WHERE c.actual IS NULL OR a.call_id IS NULL OR p.role!=c.role OR p.run_id!=?
        OR a.ceiling!=c.ceiling OR round(p.cost_usd*1000000)!=c.actual`, runId);
    if (gaps) issues.push("unreconciled_calls");
    const outcomes = this.#db.prepare(`SELECT DISTINCT outcome FROM proxy_audit
      WHERE outcome NOT IN ('measured','request_blocked') ORDER BY outcome`).all();
    for (const row of outcomes) issues.push(String(row.outcome));
    if (this.status().reservedUsd !== 0) issues.push("outstanding_reservations");
    return issues;
  }

  #hold(n: number) {
    const r = this.#one<RunRow>("SELECT * FROM run");
    check(Date.now() < r.started + r.wall * 1000, "wall budget exhausted");
    check(!this.#one<{hit:number}>(
      "SELECT EXISTS(SELECT 1 FROM proxy_audit WHERE outcome='over_ceiling') AS hit").hit,
      "prior charge exceeded reservation");
    check(n <= r.cap - r.spent - r.reserved, "USD budget exhausted");
    this.#run("UPDATE run SET reserved=reserved+?", n);
  }

  ticket(id: string) {
    const t = this.#one<TicketRow>("SELECT * FROM tickets WHERE id=?",id);
    return { status: t.status, turnsUsed: t.turns, spentUsd: t.spent / 1e6,
      elapsedSec: (Date.now() - t.started) / 1000, repairRound: t.round };
  }

  #slot() {
    const {count} = this.#one<{count:number}>("SELECT count(*) AS count FROM tickets WHERE status='running'");
    check(count < 3, "worker limit");
  }

  open(id: string, module: string, tier: Tier, base: string, owned: string[],
       briefHash: string, maxTurns: number, maxUsd: number) {
    identifier(id);
    check(this.arm !== "solo" && (this.arm === "free-routing" || /^M[1-4]$/.test(module)),
      "arm forbids delegation");
    check((tier === "cheap" || tier === "frontier") &&
      (this.arm === "free-routing" || (tier === "cheap") === (this.arm === "hybrid")), "wrong tier");
    check(Number.isSafeInteger(maxTurns) && maxTurns > 0 && maxTurns <= 10000, "invalid turn cap");
    const cap = units(maxUsd);
    this.#transaction(() => {
      this.#slot();
      this.#hold(cap);
      const live = this.#db.prepare("SELECT owned FROM tickets WHERE status NOT IN ('accepted','discarded')").all();
      for (const row of live) {
        const files = JSON.parse(String(row.owned)) as string[];
        check(!owned.some(path => files.includes(path)), "overlapping ownership");
      }
      this.#run(`INSERT INTO tickets(id,module,tier,base,owned,brief_sha,turns_max,started,held)
                 VALUES(?,?,?,?,?,?,?,?,?)`,id,module,tier,base,JSON.stringify(owned),briefHash,maxTurns,Date.now(),cap);
      this.#run("INSERT INTO attempts(ticket,round,cap,brief_sha) VALUES(?,0,?,?)",id,cap,briefHash);
    });
  }

  repair(id: string, feedbackHash: string, maxUsd: number) {
    const cap = units(maxUsd);
    this.#transaction(() => {
      this.#slot();
      this.#hold(cap);
      const t = this.#one<TicketRow>("SELECT * FROM tickets WHERE id=?",id);
      check(t.status === "ready" || t.status === "failed", "ticket not repairable");
      check(t.round < 2 && t.turns < t.turns_max, "repair or turn limit");
      this.#run("UPDATE tickets SET status='running',round=round+1,held=? WHERE id=?",cap,id);
      this.#run("INSERT INTO attempts(ticket,round,cap,brief_sha) VALUES(?,?,?,?)",id,t.round+1,cap,feedbackHash);
    });
  }

  /** Reserve the worst-case cost before dispatch. Role comes from the trusted host. */
  reserve(callId: string, role: string, maxUsd: number) {
    identifier(callId);
    const n = units(maxUsd);
    this.#transaction(() => {
      let id = null;
      if (role === "lead") {
        this.#hold(n);
      } else {
        check(typeof role === "string" && role.startsWith("worker:"), "invalid role");
        id = role.slice(7);
        identifier(id);
        this.#hold(0);
        const t = this.#one<TicketRow>("SELECT * FROM tickets WHERE id=?",id);
        check(t.status === "running" && t.held >= n && t.turns < t.turns_max,
          "inactive worker or ticket limit");
        this.#run("UPDATE tickets SET held=held-?, turns=turns+1 WHERE id=?",n,id);
      }
      this.#run("INSERT INTO calls(id,role,ticket,ceiling,created) VALUES(?,?,?,?,?)",
        callId,role,id,n,Date.now());
    });
  }

  settle(callId: string, role: string, actualUsd: number) {
    const n = units(actualUsd,true);
    this.#transaction(() => this.#settle(callId, role, n));
  }

  #settle(callId: string, role: string, n: number) {
    const call = this.#one<CallRow>("SELECT * FROM calls WHERE id=? AND role=? AND actual IS NULL",callId,role);
    check(n <= call.ceiling, "charge exceeded reservation");
    this.#run("UPDATE calls SET actual=? WHERE id=?",n,callId);
    if (call.ticket) {
      this.#run("UPDATE tickets SET held=held+?,spent=spent+? WHERE id=?",call.ceiling-n,n,call.ticket);
    }
    this.#run("UPDATE run SET spent=spent+?,reserved=reserved-?",n,call.ticket ? n : call.ceiling);
    return call.ceiling;
  }

  finish(id: string, status: "ready" | "failed", patchHash: string, patch: string, violation: boolean) {
    this.#transaction(() => {
      const t = this.#one<TicketRow>("SELECT * FROM tickets WHERE id=? AND status='running'",id);
      const pending = this.#one<{n:number}>("SELECT count(*) AS n FROM calls WHERE ticket=? AND actual IS NULL",id);
      check(pending.n === 0, "unsettled calls");
      this.#run("UPDATE run SET reserved=reserved-?",t.held);
      this.#run("UPDATE tickets SET status=?,held=0 WHERE id=?",status,id);
      this.#run("UPDATE attempts SET patch_sha=?,patch=?,violation=?,result=? WHERE ticket=? AND round=?",
        patchHash,patch,Number(violation),status,id,t.round);
    });
  }

  recordTest(id:string, round:number, exitCode:number) {
    this.#run("UPDATE attempts SET test_exit=? WHERE ticket=? AND round=?",exitCode,id,round);
  }

  recordBlocked(role:string,tool:string) {
    this.#run("INSERT INTO blocked_tools VALUES(?,?,?)",role.slice(0,80),tool.slice(0,128),Date.now());
  }

  /** Settlement and the audit receipt commit or roll back together. */
  recordProxyCall(record: ProxyCallRecord) {
    this.#transaction(() => {
      const ceiling = units(record.ceilingUsd, true);
      const measured = record.measuredUsd === null ? null : units(record.measuredUsd, true);
      const charged = units(record.costUsd, true);
      if (record.outcome === "request_blocked") {
        check(record.blockedNativeTool && charged === 0 && ceiling === 0, "invalid blocked receipt");
      } else {
        check(this.#settle(record.callId, record.role, charged) === ceiling, "wrong ceiling");
        check(record.outcome === "measured" ? charged === measured : charged === ceiling, "wrong charge");
      }
      this.#run(
        `INSERT INTO proxy_calls(
          call_id, run_id, role, model, input_tok, cache_read_tok, cache_write_tok,
          output_tok, reasoning_tok, cost_usd, blocked_native_tool, ts_utc
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        record.callId, record.runId, record.role, record.model,
        record.inputTok, record.cacheReadTok, record.cacheWriteTok,
        record.outputTok, record.reasoningTok, record.costUsd,
        Number(record.blockedNativeTool), record.tsUtc,
      );
      this.#run("INSERT INTO proxy_audit VALUES(?,?,?,?,?,?)",
        record.callId,record.outcome,ceiling,measured,record.round,record.requestSha256);
    });
  }

  listProxyCalls(): ProxyCallRecord[] {
    const rows = this.#db.prepare(`SELECT p.*, a.outcome, a.measured, a.ceiling, a.round, a.request_sha
      FROM proxy_calls p LEFT JOIN proxy_audit a ON a.call_id=p.call_id ORDER BY p.rowid`).all();
    return rows.map(r => ({
      callId: String(r.call_id),
      requestSha256: String(r.request_sha),
      runId: String(r.run_id),
      role: String(r.role),
      model: String(r.model),
      inputTok: Number(r.input_tok),
      cacheReadTok: Number(r.cache_read_tok),
      cacheWriteTok: Number(r.cache_write_tok),
      outputTok: Number(r.output_tok),
      reasoningTok: Number(r.reasoning_tok),
      costUsd: Number(r.cost_usd),
      ceilingUsd: Number(r.ceiling) / 1e6,
      measuredUsd: r.measured === null ? null : Number(r.measured) / 1e6,
      outcome: (r.outcome ?? "missing_usage") as MeterOutcome,
      round: r.round === null ? null : Number(r.round),
      blockedNativeTool: Boolean(r.blocked_native_tool),
      tsUtc: String(r.ts_utc),
    }));
  }

  listTickets() {
    return this.#db.prepare("SELECT id, accepted_commit FROM tickets ORDER BY rowid").all().map(row => {
      const id = String(row.id);
      const attempts = this.#db.prepare(`SELECT round, cap, brief_sha, patch_sha,
        violation, result, test_exit FROM attempts WHERE ticket=? ORDER BY round`).all(id);
      return {
        ...this.ticketRecord(id),
        appliedCommitSha: row.accepted_commit === null ? null : String(row.accepted_commit),
        attempts: attempts.map(a => ({
          round: Number(a.round), capUsd: Number(a.cap)/1e6, instructionSha256: String(a.brief_sha),
          patchSha256: a.patch_sha === null ? null : String(a.patch_sha),
          boundaryViolation: a.violation === null ? null : Boolean(a.violation),
          result: a.result === null ? null : String(a.result),
          testExit: a.test_exit === null ? null : Number(a.test_exit),
        })),
      };
    });
  }

  ticketRecord(id: string): TicketRecord {
    const row = this.#one<Record<string, Bind>>("SELECT * FROM tickets WHERE id=?", id);
    return {
      id: String(row.id),
      module: String(row.module),
      tier: String(row.tier) as Tier,
      base: String(row.base),
      owned: JSON.parse(String(row.owned)) as string[],
      briefSha: String(row.brief_sha),
      turnsMax: Number(row.turns_max),
      round: Number(row.round),
      turns: Number(row.turns),
      status: String(row.status),
      spentUsd: Number(row.spent) / 1e6,
      rescued: row.rescued === null ? null : Number(row.rescued),
    };
  }

  blockedTools(): Array<{ role: string; tool: string; created: number }> {
    const rows = this.#db.prepare("SELECT role, tool, created FROM blocked_tools ORDER BY rowid").all() as Array<Record<string, Bind>>;
    return rows.map(r => ({ role: String(r.role), tool: String(r.tool), created: Number(r.created) }));
  }

  recordRescue(id:string, rescued:boolean) {
    this.#run("UPDATE tickets SET rescued=? WHERE id=? AND status='accepted'",Number(rescued),id);
  }

  closeTicket(id: string, status: "accepted" | "discarded", commit: string|null=null) {
    const result = this.#run(`UPDATE tickets SET status=?,accepted_commit=? WHERE id=? AND
      (status='ready' OR (status='failed' AND ?='discarded'))`,status,commit,id,status);
    check(result.changes === 1, "ticket not closable");
  }

  close() { this.#db.close(); }
}
