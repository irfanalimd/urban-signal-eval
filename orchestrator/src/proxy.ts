/** Loopback proxy. The host owns all tokens and the upstream. Roles never come from client headers. */
import {randomBytes, randomUUID} from "node:crypto";
import {createServer, type IncomingMessage, type ServerResponse} from "node:http";
import {check, identifier, type Budget, type MeterOutcome} from "./budget.js";
import {DEFAULT_RATE_CARD, estimateCeilingUsd, priceUsageUsd, type RateCard} from "./rate-card.js";
import {blockedRequest, emptyUsage, ProviderReply} from "./provider.js";
import {hash} from "./workspace.js";
export {DISALLOWED_NATIVE_TOOLS} from "./provider.js";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const limits = new Map([
  ["/v1/responses", ["max_output_tokens"]],
  ["/v1/chat/completions", ["max_completion_tokens", "max_tokens"]],
  ["/v1/messages", ["max_tokens"]],
]);

export interface UpstreamTarget {
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ProxyOptions {
  runId: string;
  budget: Budget;
  upstreamBaseUrl: string;
  upstreamHeaders?: Readonly<Record<string, string>>;
  modelUpstreams?: Readonly<Record<string, UpstreamTarget>>;
  rateCard?: RateCard;
  defaultMaxOutputTokens?: number;
  upstreamTimeoutMs?: number;
}

export interface MeteringProxy {
  readonly url: string;
  readonly port: number;
  issueToken(role: string, model?: string): string;
  revokeToken(token: string): Promise<void>;
  close(): Promise<void>;
}

interface Grant {
  role: string;
  model?: string;
  round: number | null;
  pending: Set<Promise<void>>;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {"content-type":"application/json","content-length":Buffer.byteLength(payload)});
  res.end(payload);
}

async function readBody(req: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    check(total <= MAX_BODY_BYTES, "payload too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Check complete events before forwarding. Never release a partial tool call. */
async function stream(body: ReadableStream<Uint8Array>, reply: ProviderReply, res: ServerResponse) {
  const decoder = new TextDecoder("utf-8", {fatal:true});
  let bytes = 0, pending = "", held = "";
  function process(frame: string) {
    reply.event(frame);
    if (reply.blockedTool || reply.mismatch) return false;
    if (reply.holdToolFrames || reply.hasFinalUsage) held += frame + "\n\n";
    else res.write(frame + "\n\n");
    return true;
  }
  for await (const buf of body) {
    bytes += buf.length;
    check(bytes <= MAX_BODY_BYTES, "response too large");
    pending += decoder.decode(buf, {stream:true});
    const frames = pending.split(/\r\n\r\n|\n\n|\r\r/);
    pending = frames.pop()!;
    for (const frame of frames) if (!process(frame)) {
      await body.cancel().catch(() => {});
      return "";
    }
  }
  pending += decoder.decode();
  if (pending && !process(pending)) return "";
  return held;
}

function cleanHeaders(raw?: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    const lower = k.toLowerCase();
    check(typeof v === "string" && !/[\r\n]/.test(k) && !/[\r\n]/.test(v), "invalid upstream header");
    check(lower !== "content-type" && lower !== "x-eval-role", "reserved upstream header");
    out[lower] = v;
  }
  return out;
}

export async function startMeteringProxy(options: ProxyOptions): Promise<MeteringProxy> {
  const {runId,budget} = options;
  const rateCard = structuredClone(options.rateCard ?? DEFAULT_RATE_CARD);
  check(rateCard.date === budget.status().rateCardDate, "rate card date mismatch");
  const defaultMaxOut = options.defaultMaxOutputTokens ?? 4096;
  const timeoutMs = options.upstreamTimeoutMs ?? 120_000;
  const upstream = options.upstreamBaseUrl.replace(/\/$/, "");
  const upstreamHeaders = cleanHeaders(options.upstreamHeaders);
  const modelUpstreams = new Map<string, { baseUrl: string; headers: Record<string, string> }>();
  if (options.modelUpstreams) {
    for (const [m, cfg] of Object.entries(options.modelUpstreams)) {
      modelUpstreams.set(m, { baseUrl: cfg.baseUrl.replace(/\/$/, ""), headers: cleanHeaders(cfg.headers) });
    }
  }
  const tokens = new Map<string,Grant>();
  let closed = false;
  function issueToken(role: string, model?: string): string {
    check(!closed, "proxy closed");
    let round = null;
    if (role !== "lead") {
      check(role.startsWith("worker:"), "invalid role");
      const ticketId = role.slice(7);
      identifier(ticketId);
      const ticket = budget.ticket(ticketId);
      check(ticket.status === "running", "inactive worker");
      round = ticket.repairRound;
    }
    const token = randomBytes(32).toString("hex");
    tokens.set(token, {role, model, round, pending:new Set()});
    return token;
  }
  async function revokeToken(token: string) {
    const grant = tokens.get(token);
    tokens.delete(token);
    if (grant) await Promise.allSettled(grant.pending);
  }

  async function handle(req: IncomingMessage, res: ServerResponse, token: string, grant: Grant) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "", "http://127.0.0.1");
    } catch {
      return sendJson(res,400,{error:"invalid_url"});
    }
    const path = parsedUrl.pathname;
    const rawTarget = parsedUrl.pathname + parsedUrl.search;
    const fields = limits.get(path);
    if (req.method !== "POST" || !fields) return sendJson(res,404,{error:"unsupported_endpoint"});
    let parsed: Record<string, unknown>;
    const snap = budget.status();
    const readTimeout = setTimeout(() => req.destroy(),
      Math.min(timeoutMs,Math.max(1,(snap.capWallSec-snap.elapsedWallSec)*1000)));
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(await readBody(req)));
      check(parsed && typeof parsed === "object" && !Array.isArray(parsed),"expected object");
    } catch {
      return sendJson(res,400,{error:"invalid_json"});
    } finally {
      clearTimeout(readTimeout);
    }

    const {role,round} = grant;
    const owner = round === null ? undefined : budget.ticket(role.slice(7));
    if (!tokens.has(token) || (owner && (owner.repairRound !== round || owner.status !== "running"))) {
      return sendJson(res,401,{error:"expired_token"});
    }
    const model = typeof parsed.model === "string" ? parsed.model : "";
    if (grant.model && model !== grant.model) return sendJson(res,403,{error:"model_mismatch"});
    const meta = {callId:"call_" + randomUUID().replaceAll("-",""),runId,role,round,model,
      tsUtc:new Date().toISOString()};
    let ceilingUsd: number;
    let maxOutput: number;
    let body: string;
    try {
      const blocked = blockedRequest(parsed);
      if (blocked) {
        budget.recordBlocked(role,blocked);
        budget.recordProxyCall({...meta,...emptyUsage(),requestSha256:hash(JSON.stringify(parsed)),
          costUsd:0,ceilingUsd:0,measuredUsd:0,
          outcome:"request_blocked",blockedNativeTool:true});
        return sendJson(res,403,{error:"native_subagent_blocked",tool:blocked});
      }
      const set = ["max_output_tokens","max_tokens","max_completion_tokens"].filter(k => k in parsed);
      check(set.length <= 1 && (!set.length || fields.includes(set[0]!)), "ambiguous output limit");
      check((parsed.n ?? 1) === 1 && !("best_of" in parsed), "multiple completions unsupported");
      check(!("previous_response_id" in parsed), "stateful previous_response_id unsupported");
      const field = set[0] ?? fields[0]!;
      const maxOut = field in parsed ? parsed[field] : defaultMaxOut;
      check(typeof maxOut === "number" && Number.isSafeInteger(maxOut) && maxOut > 0, "invalid output limit");
      parsed[field] = maxOut;
      maxOutput = maxOut;
      if (path === "/v1/chat/completions" && parsed.stream === true) {
        const opts = parsed.stream_options;
        check(opts === undefined || (opts && typeof opts === "object" && !Array.isArray(opts)), "invalid stream_options");
        parsed.stream_options = {...(opts as Record<string, unknown> | undefined), include_usage: true};
      }
      // Reserve for precisely the JSON sent, including the default output limit.
      body = JSON.stringify(parsed);
      ceilingUsd = estimateCeilingUsd(rateCard,model,Buffer.byteLength(body),maxOut);
    } catch (err) {
      return sendJson(res,400,{error:err instanceof Error ? err.message : "invalid request"});
    }
    try {
      budget.reserve(meta.callId,role,ceilingUsd);
    } catch (err) {
      return sendJson(res,402,{error:err instanceof Error ? err.message : "budget_exhausted"});
    }

    const reply = new ProviderReply(path,model);
    const controller = new AbortController();
    const wall = budget.status();
    const timer = setTimeout(() => controller.abort(),
      Math.min(timeoutMs, Math.max(1,(wall.capWallSec-wall.elapsedWallSec)*1000)));
    let outcome: MeterOutcome = "upstream_error";
    let measuredUsd: number | null = null;
    let payload: string | Buffer = "";
    try {
      const route = modelUpstreams.get(model);
      const targetBase = route ? route.baseUrl : upstream;
      const targetHeaders = route ? route.headers : upstreamHeaders;
      const headers: Record<string,string> = {...targetHeaders,"content-type":"application/json","x-eval-role":role};
      for (const h of ["anthropic-version", "anthropic-beta"] as const) {
        const val = req.headers[h];
        if (typeof val === "string" && !/[\r\n]/.test(val)) headers[h] = val;
      }
      const response = await fetch(targetBase+rawTarget, {method:"POST",headers,body,redirect:"error",signal:controller.signal});
      if (!response.ok || !response.body) {
        await response.body?.cancel();
      } else {
        outcome = "invalid_response";
        if (response.headers.get("content-type")?.includes("text/event-stream")) {
          res.writeHead(200, {"content-type":"text/event-stream","cache-control":"no-cache"});
          payload = await stream(response.body,reply,res);
        } else {
          payload = await readBody(response.body);
          reply.consume(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(payload)));
        }
        if (reply.mismatch) outcome = "model_mismatch";
        else if (!reply.complete) outcome = "missing_usage";
        else {
          measuredUsd = priceUsageUsd(rateCard,model,reply.usage).usd;
          if (measuredUsd > ceilingUsd) outcome = "over_ceiling";
          else if (reply.usage.outputTok + reply.usage.reasoningTok > maxOutput) outcome = "invalid_response";
          else outcome = "measured";
        }
      }
    } catch {
      if (controller.signal.aborted) outcome = "upstream_error";
    } finally {
      clearTimeout(timer);
    }

    const tool = reply.blockedTool;
    if (tool) budget.recordBlocked(role,tool);
    budget.recordProxyCall({...meta,...reply.usage,requestSha256:hash(body),ceilingUsd,measuredUsd,outcome,
      costUsd:outcome === "measured" ? measuredUsd! : ceilingUsd, blockedNativeTool:!!tool});
    if (tool || outcome !== "measured") {
      const error = tool ? {error:"native_subagent_blocked",tool} : {error:outcome};
      if (res.headersSent) return void res.end("event: error\ndata: "+JSON.stringify(error)+"\n\n");
      return sendJson(res,tool ? 403 : 502,error);
    }
    if (!res.headersSent) res.writeHead(200, {"content-type":"application/json"});
    res.end(payload);
  }

  const pending = new Set<Promise<void>>();
  const server = createServer((req,res) => {
    const auth = req.headers.authorization;
    const apiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : apiKey;
    const grant = tokens.get(token);
    if (!grant || closed) return sendJson(res,401,{error:"unauthorized"});
    const task = handle(req,res,token,grant).catch(() => {
      if (!res.headersSent) sendJson(res,500,{error:"proxy_failure"});
      else res.destroy();
    }).finally(() => {
      pending.delete(task);
      grant.pending.delete(task);
    });
    grant.pending.add(task);
    pending.add(task);
  });
  await new Promise<void>((resolve,reject) => {
    server.once("error",reject);
    server.listen(0,"127.0.0.1",resolve);
  });
  const addr = server.address();
  check(addr && typeof addr !== "string","failed to bind proxy");
  const port = addr.port;
  return {
    url:"http://127.0.0.1:"+port,port,issueToken,revokeToken,
    async close() {
      if (closed) return;
      closed = true;
      tokens.clear();
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await Promise.all([stopped,...pending]);
    },
  };
}
