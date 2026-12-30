import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const LIVE_PROXY = fileURLToPath(new URL("../dist/live-proxy.js", import.meta.url));

test("live-proxy CLI meters Anthropic x-api-key calls, injects host secret, and writes reconciled report", async t => {
  const dir = mkdtempSync(join(tmpdir(), "traffic-live-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let seenUpstreamKey = null;
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    seenUpstreamKey = req.headers["x-api-key"];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      model: "claude-sonnet-4-6-20260217",
      usage: { input_tokens: 120, output_tokens: 40 },
      content: [{ type: "text", text: "ok" }],
    }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => upstream.close(() => resolve())));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const dbPath = join(dir, "meter.db");
  const outPath = join(dir, "meter.json");
  const child = spawn(
    process.execPath,
    [
      LIVE_PROXY,
      "--provider", "anthropic",
      "--upstream", upstreamUrl,
      "--model", "claude-sonnet-4-6",
      "--cap-usd", "2",
      "--db", dbPath,
      "--out", outPath,
    ],
    {
      env: { ...process.env, ANTHROPIC_API_KEY: "host-real-secret-xyz" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });

  const rl = createInterface({ input: child.stdout });
  const ready = await new Promise((resolve, reject) => {
    rl.once("line", line => resolve(JSON.parse(line)));
    child.once("exit", code => reject(new Error(`proxy exited early: ${code}`)));
  });
  assert.equal(ready.status, "listening");

  // Anthropic SDK sends x-api-key (no Authorization header) with the ephemeral proxy token
  const resp = await fetch(ready.url + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": ready.leadToken },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 100 }),
  });
  assert.equal(resp.status, 200);
  await resp.json();
  assert.equal(seenUpstreamKey, "host-real-secret-xyz");

  const exited = new Promise(resolve => child.once("exit", code => resolve(code)));
  child.kill("SIGTERM");
  assert.equal(await exited, 0);
  rl.close();

  const report = JSON.parse(readFileSync(outPath, "utf8"));
  assert.equal(report.format, "signal-meter/1");
  assert.equal(report.meterComplete, true);
  assert.equal(report.proxyCallCount, 1);
  assert.ok(report.budget.spentUsd > 0);
});
