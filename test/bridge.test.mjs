import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildRunner } from "../runtime/build.mjs";
import { frame, junctionId, sampleM1, topology } from "./fixtures.mjs";

const init = { type: "init", mode: "full", topology: topology() };
const tick = { type: "tick", frame: frame(0) };
const ready = { type: "ready", version: "3.0" };
const action = (tick, phase) => ({ type: "action", tick, actions: { [junctionId]: phase } });
const line = message => JSON.stringify(message) + "\n";

function run(messages, { runner = "dist/runner.mjs", fail = false } = {}) {
  const input = messages.map(msg => typeof msg === "string" ? msg : line(msg)).join("");
  const result = spawnSync(process.execPath, [
    "--permission", "--no-warnings", "--disallow-code-generation-from-strings",
    "--frozen-intrinsics", "--disable-proto=throw", runner,
  ], { input, encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, fail ? 1 : 0, result.stderr);
  assert.equal(result.stderr, fail ? "E_PROTOCOL_MALFORMED\n" : "");
  return result.stdout.split("\n").filter(Boolean).map(row => JSON.parse(row));
}

test("first action respects a forced hold", () => {
  assert.deepEqual(run([init, tick]), [ready, action(0, 0)]);
});

test("336 decisions on both phase permutations", () => {
  for (const offset of [0, 2]) {
    const messages = [{ ...init, topology: topology(offset) }];
    const expected = [ready];
    for (let t = 0; t < 1680; t += 5) {
      const time = t % 110;
      const index = [35, 55, 90, 110].findIndex(end => time < end);
      const phase = (index + offset) % 4;
      const ageSec = time - [0, 35, 55, 90][index];
      const legalPhases = ageSec < (index % 2 ? 10 : 15) ? [phase] : [0, 1, 2, 3];
      const signals = [{ junctionId, phase, ageSec, legalPhases }];
      messages.push({ type: "tick", frame: frame(t, { signals }) });
      expected.push(action(t, [30, 50, 85, 105].includes(time) ? (phase + 1) % 4 : phase));
    }
    const replies = run(messages);
    assert.equal(replies.length, messages.length);
    assert.deepEqual(replies[0], ready);
    for (let i = 1; i < messages.length; i++) {
      const { tick, signals } = messages[i].frame;
      const phase = replies[i].actions[junctionId];
      assert.deepEqual(replies[i], action(tick, phase));
      assert.ok(signals[0].legalPhases.includes(phase));
    }
    if (process.env.CHECK_STARTER === "1") assert.deepEqual(replies, expected);
  }
});

function padLine(record, bytes) {
  const row = line(record);
  return " ".repeat(bytes - Buffer.byteLength(row)) + row;
}

test("request limits count UTF-8 bytes and LF, independent of pipe chunking", () => {
  const start = { ...init, note: "é" };
  assert.deepEqual(run([padLine(start, 256 * 1024), padLine(tick, 64 * 1024)]),
    [ready, action(0, 0)]);
  assert.deepEqual(run([padLine(start, 256 * 1024 + 1)], { fail: true }), []);
  assert.deepEqual(run([init, padLine(tick, 64 * 1024 + 1)], { fail: true }), [ready]);
});

test("reject a second init, a mismatched mode, a skipped tick, a fragment or invalid JSON", () => {
  for (const bad of [init, { type: "tick_m5" }, { ...tick, frame: frame(5) }, "{", "{\n"]) {
    assert.deepEqual(run([init, bad], { fail: true }), [ready]);
  }
});

async function withSources(context, files) {
  const dir = await mkdtemp(join(tmpdir(), "signals-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const src = join(dir, "src");
  await cp("src", src, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(src, name + ".ts"), text);
  const runner = join(dir, "runner.mjs");
  await buildRunner(src, runner);
  assert.ok(!(await readFile(runner, "utf8")).includes(dir));
  return runner;
}

test("M5-only skips other initializers, receives frozen host data and returns a raw proposal", async context => {
  const runner = await withSources(context, {
    policy: `export function createPolicy(topology, graph) {
      if (!Object.isFrozen(topology.edges[0].lanes) || !Object.isFrozen(graph.corridors)) throw Error();
      return { decide(tick, m1, m2, m4) {
        if (!Object.isFrozen(m1.lanes) || !Object.isFrozen(m2.byLane) || !Object.isFrozen(m4.byJunction)) throw Error();
        return { [topology.junctions[0].junctionId]: 2 };
      }};
    }`,
    telemetry: "throw Error(); export function createTelemetry() {}",
    transit: "throw Error(); export function createTransitTracker() {}",
    topology: "throw Error(); export function buildGraph() {}",
    safety: "throw Error(); export function createSafety() {}",
  });
  const start = { ...init, mode: "m5_only", m3: { corridors: [] } };
  const step = {
    type: "tick_m5", tick: 0, m1: sampleM1(), m2: { tick: 0, byLane: {} },
    m4: { tick: 0, byJunction: { [junctionId]: { phase: 0, legalPhases: [0] } } },
  };
  assert.deepEqual(run([start, padLine(step, 192 * 1024)], { runner }), [ready, action(0, 2)]);
  assert.deepEqual(run([start, padLine(step, 192 * 1024 + 1)], { runner, fail: true }), [ready]);
});

test("a module cannot mutate an earlier module's observations", async context => {
  const runner = await withSources(context, {
    policy: `export function createPolicy(topology, graph) {
      return { decide(tick, m1) {
        const lane = topology.edges[0].lanes[0];
        m1.lanes[lane].vehicles = 123;
        return { [topology.junctions[0].junctionId]: 0 };
      }};
    }`,
  });
  assert.deepEqual(run([init, tick], { runner, fail: true }), [ready]);
});
