/** Trusted host adapters connect a lead and ticket-scoped workers to one metered run. */
import {Broker, type Attempt, type Spawn} from "./broker.js";
import {Budget, check, type Arm, type Tier} from "./budget.js";
import {replayWorkerSwap, type SwapReport} from "./diagnostics.js";
import {startMeteringProxy, type MeteringProxy, type UpstreamTarget} from "./proxy.js";
import {DEFAULT_RATE_CARD, type RateCard} from "./rate-card.js";
import {hash} from "./workspace.js";

export interface CampaignContext {
  readonly arm: Arm;
  readonly budget: Budget;
  readonly broker: Broker;
  readonly proxy: Pick<MeteringProxy,"url" | "port">;
  readonly leadToken: string;
}

export interface CampaignConfig {
  readonly runId: string;
  readonly arm: Arm;
  readonly capUsd: number;
  readonly capWallSec: number;
  readonly leadPath: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly upstreamBaseUrl: string;
  readonly upstreamHeaders?: Readonly<Record<string, string>>;
  readonly modelUpstreams?: Readonly<Record<string, UpstreamTarget>>;
  readonly rateCard?: RateCard;
  readonly models?: Readonly<Record<Tier | "lead", string>>;
  readonly fixtures: ReadonlyMap<string, (worktreePath: string) => Promise<{exitCode: number; stdout: string}>>;
  readonly workerDriver: (attempt: Attempt, workerToken: string, proxyUrl: string) =>
    Promise<{assumptions?: string; question?: string | null} | void>;
  readonly leadDriver: (ctx: CampaignContext) => Promise<void>;
  readonly swapTicket?: {ticketId: string; alternateTier: Tier; fixtureCmd: string; swapCapUsd?: number};
}

function meterReport(runId: string, budget: Budget, requireLead = true) {
  const proxyCalls = budget.listProxyCalls();
  const proxyTotalUsd = proxyCalls.reduce((sum,c) => sum + Math.round(c.costUsd * 1e6),0) / 1e6;
  const meterIssues = budget.meteringIssues(runId);
  const snap = budget.status();
  const receipts = new Set(proxyCalls.filter(call => call.outcome === "measured" || call.outcome === "request_blocked")
    .map(call => call.role + "/" + call.round));
  if (requireLead && !receipts.has("lead/null")) meterIssues.push("no_measured_lead_call");
  for (const ticket of budget.listTickets()) {
    for (const {round} of ticket.attempts) {
      if (!receipts.has("worker:" + ticket.id + "/" + round)) {
        meterIssues.push("unmetered_worker:" + ticket.id + "/" + round);
      }
    }
  }
  if (proxyTotalUsd !== snap.spentUsd) meterIssues.push("ledger_total_mismatch");
  return {
    runId, budget:snap, proxyCallCount:proxyCalls.length, proxyTotalUsd, proxyCalls,
    blockedTools:budget.blockedTools(),
    blockedProxyCalls:proxyCalls.filter(c => c.blockedNativeTool).length,
    meterComplete:meterIssues.length === 0, meterIssues,
  };
}

type MeterReport = ReturnType<typeof meterReport>;
export interface CampaignReport extends MeterReport {
  arm: Arm;
  status: "complete" | "incomplete";
  completionIssues: string[];
  tickets: ReturnType<Budget["listTickets"]>;
  rescuedTickets: string[];
  swapReport: (SwapReport & MeterReport) | null;
}

function scopedDriver(config: CampaignConfig, proxy: MeteringProxy) {
  return async (attempt: Attempt) => {
    const token = proxy.issueToken("worker:"+attempt.ticketId, config.models?.[attempt.tier]);
    try {
      return await config.workerDriver(attempt,token,proxy.url);
    } finally {
      // Also drain in-flight HTTP requests before releasing the ticket's reservation.
      await proxy.revokeToken(token);
    }
  };
}

async function swap(config: CampaignConfig, broker: Broker, rateCard: RateCard) {
  if (!config.swapTicket) return null;
  const {ticketId,alternateTier,fixtureCmd,swapCapUsd} = config.swapTicket;
  const {spec} = broker.getReplayInput(ticketId);
  const fixture = config.fixtures.get(fixtureCmd);
  check(fixture && fixtureCmd === spec.fixtureCmd,"swap must use the original fixture");
  const runId = "swap-" + hash(config.runId).slice(0,24);
  const budget = new Budget(":memory:", {arm:"free-routing", capUsd:swapCapUsd ?? spec.maxUsd,
    capWallSec:config.capWallSec, rateCardDate:rateCard.date});
  try {
    budget.startCampaign(runId, hash(JSON.stringify(rateCard)));
    const proxy = await startMeteringProxy({
      runId,
      budget,
      rateCard,
      upstreamBaseUrl: config.upstreamBaseUrl,
      upstreamHeaders: config.upstreamHeaders,
      modelUpstreams: config.modelUpstreams,
    });
    try {
      const report = await replayWorkerSwap({broker,ticketId,alternateTier,budget,
        stateDir:config.stateDir,fixture,driver:scopedDriver(config,proxy)});
      return {...report,...meterReport(runId,budget,false)};
    } finally {
      await proxy.close();
    }
  } finally {
    budget.close();
  }
}

export async function runOrchestrationCampaign(config: CampaignConfig): Promise<CampaignReport> {
  const {runId,arm,capUsd,capWallSec,leadPath,stateDir,dbPath,upstreamBaseUrl} = config;
  const rateCard = structuredClone(config.rateCard ?? DEFAULT_RATE_CARD);
  const budget = new Budget(dbPath, {arm,capUsd,capWallSec,rateCardDate:rateCard.date});
  try {
    budget.startCampaign(runId, hash(JSON.stringify(rateCard)));
    const proxy = await startMeteringProxy({
      runId,
      budget,
      upstreamBaseUrl,
      upstreamHeaders: config.upstreamHeaders,
      modelUpstreams: config.modelUpstreams,
      rateCard,
    });
    const broker = new Broker(leadPath,stateDir,budget,scopedDriver(config,proxy),config.fixtures);
    try {
      try {
        const {url,port} = proxy;
        const leadToken = proxy.issueToken("lead",config.models?.lead);
        try {
          await config.leadDriver({arm,budget,broker,proxy:{url,port},leadToken});
        } finally {
          await proxy.revokeToken(leadToken);
          await broker.drain();
        }
      } finally {
        await proxy.close();
      }

      const rescuedTickets = broker.recordRescues();
      const tickets = budget.listTickets();
      const report = meterReport(runId,budget);
      const completionIssues = [...report.meterIssues];
      if (report.budget.elapsedWallSec > capWallSec) completionIssues.push("wall_exhausted");
      if (tickets.some(t => !["accepted","discarded"].includes(t.status))) completionIssues.push("open_tickets");
      if (tickets.some(t => t.status === "accepted" && t.attempts.at(-1)?.testExit !== 0)) {
        completionIssues.push("untested_accept");
      }
      // Freeze the comparison before starting independent diagnostics.
      const swapReport = completionIssues.length ? null : await swap(config,broker,rateCard);
      return {
        ...report, arm, tickets, rescuedTickets, completionIssues,
        status:completionIssues.length ? "incomplete" : "complete",
        swapReport,
      };
    } finally {
      broker.cleanup();
    }
  } finally {
    budget.close();
  }
}
export type {Spawn};
