/** Parse the narrow JSON/SSE subset used by the proxy. No provider SDK or credentials. */
import { check } from "./budget.js";
import type { TokenUsage } from "./rate-card.js";

export const DISALLOWED_NATIVE_TOOLS = Object.freeze([
  "Agent", "Task", "TeamCreate", "SendMessage", "spawn_agent", "delegate_task",
  "invoke_subagent", "codex-auto-review", "run_workflow", "followup_task",
  "send_message", "wait_agent", "interrupt_agent", "resume_agent", "close_agent",
]);
const canonical = (name: string) => name.toLowerCase().replaceAll("-", "_");
const blocked = new Set(DISALLOWED_NATIVE_TOOLS.map(canonical));
function forbidden(name: unknown): string | undefined {
  if (typeof name !== "string") return;
  const leaf = canonical(name).split(/__|[.:/]/).at(-1)!;
  if (blocked.has(leaf)) return name;
}

type Obj = Record<string, unknown>;
function object(value: unknown): Obj {
  check(value && typeof value === "object" && !Array.isArray(value), "expected object");
  return value as Obj;
}

function tools(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return forbidden(value);
  const rec = object(value);
  return forbidden(rec.name) || forbidden(rec.type) ||
    forbidden((rec.function as Obj | undefined)?.name);
}

export function blockedRequest(body: Obj) {
  for (const list of [body.tools, body.functions,(body.tool_choice as Obj | undefined)?.tools]) {
    if (Array.isArray(list)) for (const entry of list) {
      const hit = tools(entry);
      if (hit) return hit;
    }
  }
  return tools(body.tool_choice) || tools(body.function_call);
}

function count(value: unknown): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0, "bad usage");
  return value;
}
function detail(details: unknown, key: string): number {
  if (details == null) return 0;
  const obj = object(details);
  return key in obj && obj[key] != null ? count(obj[key]) : 0;
}

export function emptyUsage(): TokenUsage {
  return {inputTok: 0, cacheReadTok: 0, cacheWriteTok: 0, outputTok: 0, reasoningTok: 0};
}

function sameModel(requested: string, actual: unknown): boolean {
  if (actual == null) return true;
  if (typeof actual !== "string") return false;
  if (actual === requested) return true;
  if (!actual.startsWith(requested + "-")) return false;
  const suffix = actual.slice(requested.length + 1);
  return /^\d{4}-\d{2}-\d{2}$/.test(suffix) || /^\d{8}$/.test(suffix);
}

/** Parse cumulative usage once, from a terminal event. Anthropic splits input and
 * output between message_start and message_delta. An input-only start is incomplete. */
export class ProviderReply {
  usage = emptyUsage();
  hasFinalUsage = false;
  #terminal = false;
  mismatch = false;
  blockedTool?: string;
  holdToolFrames = false;
  #names = new Map<string, string>();
  #inputSeen = false;

  constructor(private path: string, private model: string) {}

  get complete() {
    return this.hasFinalUsage && this.#terminal && Object.values(this.usage).some(n => n > 0);
  }

  #openAi(data: Obj) {
    const prompt = count(data.prompt_tokens ?? data.input_tokens);
    const output = count(data.completion_tokens ?? data.output_tokens);
    if ("total_tokens" in data) check(count(data.total_tokens) === prompt + output, "inconsistent total");
    const inputDetails = data.prompt_tokens_details ?? data.input_tokens_details;
    const cacheReadTok = detail(inputDetails, "cached_tokens");
    const cacheWriteTok = detail(inputDetails, "cache_write_tokens");
    const reasoningTok = detail(data.completion_tokens_details ?? data.output_tokens_details, "reasoning_tokens");
    check(cacheReadTok + cacheWriteTok <= prompt && reasoningTok <= output, "inconsistent usage");
    this.usage = {inputTok: prompt - cacheReadTok - cacheWriteTok, cacheReadTok, cacheWriteTok,
      outputTok: output - reasoningTok, reasoningTok};
    this.hasFinalUsage = true;
  }

  #anthropic(data: Obj, final: boolean) {
    if ("input_tokens" in data && data.input_tokens != null) {
      this.usage.inputTok = count(data.input_tokens);
      this.#inputSeen = true;
    }
    if ("cache_read_input_tokens" in data && data.cache_read_input_tokens != null) {
      this.usage.cacheReadTok = count(data.cache_read_input_tokens);
    }
    if ("cache_creation_input_tokens" in data && data.cache_creation_input_tokens != null) {
      this.usage.cacheWriteTok = count(data.cache_creation_input_tokens);
    }
    if (final && "output_tokens" in data && data.output_tokens != null) {
      this.usage.outputTok = count(data.output_tokens);
      this.usage.reasoningTok = detail(data, "thinking_tokens");
      this.hasFinalUsage = this.#inputSeen;
    }
  }

  #chat(choices: unknown[]) {
    for (const [i, raw] of choices.entries()) {
      const choice = object(raw);
      const message = object(choice.message ?? choice.delta ?? {});
      const calls = message.tool_calls ?? (message.function_call ? [{function: message.function_call}] : []);
      check(Array.isArray(calls), "invalid calls");
      for (const [j, rawCall] of calls.entries()) {
        // Chat deltas may split a function name across multiple valid SSE events.
        this.holdToolFrames = true;
        const call = object(rawCall);
        const name = (call.function as Obj | undefined)?.name ?? call.name;
        if (typeof name !== "string") continue;
        const id = count(choice.index ?? i) + "-" + count(call.index ?? j);
        const combined = (this.#names.get(id) ?? "") + name;
        check(combined.length <= 1024, "invalid function name");
        this.#names.set(id, combined);
        this.blockedTool ??= forbidden(combined) || forbidden(name);
      }
    }
  }

  consume(raw: unknown, event?: string) {
    const data = object(raw);
    const response = object(data.response ?? data.message ?? data);
    const type = data.type ?? event;
    if (event === undefined) this.#terminal = true;
    else if (this.path === "/v1/messages" && type === "message_stop") {
      check(this.hasFinalUsage,"message ended before final usage");
      this.#terminal = true;
    } else if (this.path === "/v1/responses" && (type === "response.completed" || type === "response.incomplete")) {
      this.#terminal = true;
    }
    if (!sameModel(this.model, response.model)) this.mismatch = true;
    for (const blocks of [response.output, response.content, [data.item, data.content_block]]) {
      if (Array.isArray(blocks)) for (const block of blocks) {
        if (block && typeof block === "object") this.blockedTool ??= tools(block);
      }
    }
    if (Array.isArray(data.choices)) this.#chat(data.choices);
    const usage = response.usage ?? data.usage;
    if (usage == null) return;
    check(!this.hasFinalUsage,"duplicate terminal usage");
    if (this.path === "/v1/messages") {
      this.#anthropic(object(usage), event === undefined || type === "message_delta");
    } else if (event === undefined || this.path === "/v1/chat/completions" || type === "response.completed" || type === "response.incomplete") {
      this.#openAi(object(usage));
    }
  }

  event(frame: string) {
    const lines = frame.split(/\r\n|\r|\n/);
    const kind = lines.find(line => line.startsWith("event:"))?.slice(6).trim() ?? "";
    const body = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n").trim();
    if (body === "[DONE]") {
      if (this.path === "/v1/chat/completions") this.#terminal = this.hasFinalUsage;
    } else if (body) this.consume(JSON.parse(body), kind);
  }
}
