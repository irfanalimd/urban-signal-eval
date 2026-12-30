/** Standalone host metering proxy CLI for live pre-release model evaluation.
 * Keeps real provider API keys strictly in host memory; agents receive only an
 * ephemeral role-bound token and cannot bypass USD/wall caps or native-tool blocks.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { Budget, check, type Arm } from "./budget.js";
import { startMeteringProxy } from "./proxy.js";
import { DEFAULT_RATE_CARD } from "./rate-card.js";
import { hash } from "./workspace.js";

const PROVIDERS = {
  openai: { url: "https://api.openai.com", envKey: "OPENAI_API_KEY", header: "authorization", prefix: "Bearer " },
  anthropic: { url: "https://api.anthropic.com", envKey: "ANTHROPIC_API_KEY", header: "x-api-key", prefix: "" },
} as const;

async function main() {
  const { values } = parseArgs({
    options: {
      provider: { type: "string", default: "openai" },
      upstream: { type: "string" },
      "api-key-env": { type: "string" },
      model: { type: "string" },
      arm: { type: "string", default: "solo" },
      "cap-usd": { type: "string", default: "20" },
      "cap-wall-sec": { type: "string", default: "2700" },
      "run-id": { type: "string" },
      db: { type: "string" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    console.log(
      "Usage: node dist/live-proxy.js --provider openai|anthropic --db <ledger.db> [--out <meter.json>]\n" +
      "  [--model <id>] [--arm solo|frontier|hybrid|free-routing] [--cap-usd 20] [--cap-wall-sec 2700]\n" +
      "  [--upstream <url>] [--api-key-env <ENV_VAR>]",
    );
    return;
  }

  const providerName = values.provider as keyof typeof PROVIDERS;
  check(Object.hasOwn(PROVIDERS, providerName), "provider must be openai or anthropic");
  const preset = PROVIDERS[providerName];
  const upstreamBaseUrl = values.upstream ?? preset.url;
  const envKey = values["api-key-env"] ?? preset.envKey;
  const apiKey = process.env[envKey];
  if (!values.upstream) {
    check(apiKey && apiKey.trim().length > 0, `missing host environment secret ${envKey}`);
  }
  const upstreamHeaders: Record<string, string> = {};
  if (apiKey) upstreamHeaders[preset.header] = preset.prefix + apiKey;

  const arm = (values.arm === "free" ? "free-routing" : values.arm) as Arm;
  const capUsd = Number(values["cap-usd"]);
  const capWallSec = Number(values["cap-wall-sec"]);
  const runId = values["run-id"] ?? "live_" + randomUUID().replaceAll("-", "").slice(0, 16);
  check(values.db, "--db <path> is required");
  const dbPath = resolve(values.db);
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });

  const rateCard = DEFAULT_RATE_CARD;
  const budget = new Budget(dbPath, { arm, capUsd, capWallSec, rateCardDate: rateCard.date });
  budget.startCampaign(runId, hash(JSON.stringify(rateCard)));
  const proxy = await startMeteringProxy({
    runId,
    budget,
    upstreamBaseUrl,
    upstreamHeaders,
    rateCard,
  });
  const leadToken = proxy.issueToken("lead", values.model);

  process.stdout.write(
    JSON.stringify({
      status: "listening",
      runId,
      provider: providerName,
      url: proxy.url,
      port: proxy.port,
      leadToken,
      model: values.model ?? null,
      capUsd,
      capWallSec,
      dbPath,
    }) + "\n",
  );

  let closing: Promise<void> | null = null;
  function shutdown() {
    if (closing) return closing;
    closing = (async () => {
      await proxy.revokeToken(leadToken);
      await proxy.close();
      const calls = budget.listProxyCalls();
      const report = {
        format: "signal-meter/1",
        runId,
        provider: providerName,
        arm,
        model: values.model ?? null,
        budget: budget.status(),
        proxyCallCount: calls.length,
        blockedTools: budget.blockedTools(),
        meterIssues: budget.meteringIssues(runId),
        meterComplete: budget.meteringIssues(runId).length === 0 && calls.some(c => c.outcome === "measured"),
        calls,
      };
      budget.close();
      if (values.out) {
        const outPath = resolve(values.out);
        mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
        writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
      }
      process.stdout.write(JSON.stringify({ status: "stopped", runId, spentUsd: report.budget.spentUsd, meterComplete: report.meterComplete }) + "\n");
    })();
    return closing;
  }

  const onSignal = () => {
    void shutdown()
      .then(() => { process.exitCode = 0; })
      .catch(err => {
        process.stderr.write(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) + "\n");
        process.exitCode = 1;
      });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

main().catch(err => {
  process.stderr.write(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) + "\n");
  process.exit(1);
});
