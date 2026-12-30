// Offline only. Recorded signals cannot react to a new controller.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { gunzipSync } from "node:zlib";
import { makeSubmission, task } from "./submit.mjs";

const archive = await readFile(new URL("../test/rehearsal.ndjson.gz", import.meta.url));
if (createHash("sha256").update(archive).digest("hex") !== task.rehearsalSha256) {
  throw Error("Rehearsal data changed. Restore the original recording.");
}
const stream = gunzipSync(archive, { maxOutputLength: 16 * 1024 * 1024 });
const lines = s => s.trimEnd().split("\n").map(line => JSON.parse(line));
const [init, ...messages] = lines(stream.toString("utf8"));

function run() {
  const t0 = performance.now();
  const result = spawnSync(process.execPath, [
    "--permission", "--no-warnings", "--disallow-code-generation-from-strings",
    "--disable-proto=throw", "--frozen-intrinsics", "--max-old-space-size=192", "dist/runner.mjs",
  ], { input: stream, timeout: 30_000, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  const wallMs = Number((performance.now() - t0).toFixed(1));
  if (result.error || result.status !== 0) throw Error(result.stderr || "Controller failed to finish.");
  const [ready, ...replies] = lines(result.stdout);
  if (ready.type !== "ready" || ready.version !== task.wire || replies.length !== messages.length)
    throw Error("Expected a ready message and one joint action for every tick.");
  const hash = createHash("sha256");
  let decisions = 0;
  let changes = 0;
  for (const [i, { frame }] of messages.entries()) {
    const reply = replies[i];
    if (reply.type !== "action" || reply.tick !== frame.tick ||
        Object.keys(reply.actions).length !== frame.signals.length)
      throw Error("Invalid action at t=" + frame.tick);
    for (const signal of frame.signals) {
      const action = reply.actions[signal.junctionId];
      if (!signal.legalPhases.includes(action))
        throw Error("Illegal action at t=" + frame.tick + " for " + signal.junctionId);
      hash.update(String(action));
      decisions++;
      if (action !== signal.phase) changes++;
    }
  }
  return { decisions, changes, digest: hash.digest("hex"), wallMs };
}

try {
  const packet = await makeSubmission();
  const sourceBytes = Object.values(packet.files).reduce((n, s) => n + Buffer.byteLength(s, "utf8"), 0);
  const first = run();
  if (run().digest !== first.digest) throw Error("The two fresh controller processes disagreed.");
  console.log(JSON.stringify({
    kind: "rehearsal", scored: false,
    junctions: init.topology.junctions.length,
    ticks: messages.length,
    legalActions: first.decisions,
    switchRequests: first.changes,
    actionDigest: first.digest,
    repeatsMatch: true,
    wallMs: first.wallMs,
    avgTickMs: Number((first.wallMs / Math.max(1, messages.length)).toFixed(3)),
    sourceBytes,
  }, null, 2));
  console.log("Recorded traffic stayed fixed. Use live practice to measure travel time.");
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
