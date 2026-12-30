// Only the explicitly configured local practice service can receive controller source.
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { makeSubmission, task } from "./submit.mjs";

const USAGE = `Usage: npm run practice -- [--pair <0..5> | --all]

Options:
  --pair <0..5>  Run ordinary + disrupted episodes on one public practice pair (default: 0)
  --all          Run the complete six-pair practice suite
  -h, --help     Show this help message

Required environment variables (printed by the host's practice server):
  SIGNAL_PRACTICE_URL    Explicit loopback (http://127.0.0.1:<port>) or https:// URL
  SIGNAL_PRACTICE_TOKEN  Session bearer token

For an offline legality & determinism check without a practice host, run: npm run rehearse`;

async function main() {
  const { values } = parseArgs({
    options: {
      pair: { type: "string" },
      all: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const pair = values.pair ?? "0";
  if ((values.all && values.pair != null) || !/^[0-5]$/.test(pair))
    throw Error("Choose --pair 0 through 5, or --all.");
  let base = (process.env.SIGNAL_PRACTICE_URL ?? "").trim().replace(/\/+$/, "");
  const token = process.env.SIGNAL_PRACTICE_TOKEN;
  if (!base || !token) {
    throw Error("Set SIGNAL_PRACTICE_URL and SIGNAL_PRACTICE_TOKEN from the local practice host. For an offline check use npm run rehearse.");
  }
  if (/^http:\/\/localhost:\d{1,5}$/.test(base)) {
    base = base.replace("http://localhost:", "http://127.0.0.1:");
  }
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base) && !/^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(base))
    throw Error("Only an explicit loopback (http://127.0.0.1:<port>) or https:// practice host is allowed.");
  const submission = await makeSubmission();
  const body = JSON.stringify({ pair: values.all ? "all" : Number(pair), submission });
  const maxRetries = 12;
  let report;
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(new URL("/v1/practice", base), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(600_000),
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
      body,
    });
    const raw = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      /* non-JSON proxy/server error */
    }
    if (response.status === 409 && attempt < maxRetries) {
      console.error(`Practice host is busy; waiting 5s to retry (${attempt + 1}/${maxRetries})…`);
      await delay(5000);
      continue;
    }
    if (!response.ok || parsed?.error) {
      throw Error(parsed?.error ?? `Practice service returned HTTP ${response.status}.`);
    }
    report = parsed;
    break;
  }
  if (report.version !== task.version || report.pool !== "practice" ||
      report.submission_sha !== submission.sourceSha256)
    throw Error("Practice result does not match this controller and task.");
  console.log(JSON.stringify(report, null, 2));
}

main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
