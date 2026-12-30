import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";

import { Budget } from "../dist/budget.js";
import { Broker } from "../dist/broker.js";
import { attachMcpServer } from "../dist/mcp-server.js";
import { replayWorkerSwap } from "../dist/diagnostics.js";

test("stdio MCP server drives full worker lifecycle and worker-swap replay", async t => {
  const root = mkdtempSync(join(tmpdir(), "traffic-mcp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lead = join(root, "lead");
  const state = join(root, "private");
  mkdirSync(join(lead, "src"), { recursive: true });
  mkdirSync(state, { recursive: true });
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: lead });
  writeFileSync(join(lead, "src/types.ts"), "export type Id = string;\n");
  writeFileSync(join(lead, "src/telemetry.ts"), "export const v = 0;\n");

  const budget = new Budget(join(state, "run.db"), {
    arm: "hybrid",
    capUsd: 5,
    capWallSec: 600,
    rateCardDate: "2026-12-28",
  });
  t.after(() => budget.close());

  const fixture = async path => {
    const content = readFileSync(join(path, "src/telemetry.ts"), "utf8");
    return { exitCode: content.includes("v = 2") ? 0 : 1, stdout: content };
  };
  const broker = new Broker(
    lead,
    state,
    budget,
    async attempt => {
      const target = join(attempt.worktreePath, "src/telemetry.ts");
      writeFileSync(target, attempt.round === 0 ? "export const v = 1;\n" : "export const v = 2;\n");
      return { assumptions: `round ${attempt.round}` };
    },
    new Map([["m1-check", fixture]]),
  );

  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const server = attachMcpServer(broker, clientToServer, serverToClient);
  const rl = createInterface({ input: serverToClient });
  const lines = [];
  let waiter = null;
  rl.on("line", line => {
    const parsed = JSON.parse(line);
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(parsed);
    } else {
      lines.push(parsed);
    }
  });
  const nextReply = () => lines.length ? Promise.resolve(lines.shift()) : new Promise(r => { waiter = r; });
  let seq = 1;
  async function rpc(method, params) {
    clientToServer.write(JSON.stringify({ jsonrpc: "2.0", id: seq++, method, params }) + "\n");
    return nextReply();
  }
  async function callTool(name, args) {
    const resp = await rpc("tools/call", { name, arguments: args });
    assert.equal(resp.result.isError, false, `tool ${name} failed: ${resp.result.content[0].text}`);
    return resp.result.structuredContent;
  }

  try {
    const init = await rpc("initialize", {});
    assert.equal(init.result.serverInfo.name, "traffic-eval-broker");
    const list = await rpc("tools/list", {});
    assert.equal(list.result.tools.length, 9);

    const spawned = await callTool("worker_spawn", {
      ticketId: "t1",
      module: "M1",
      ownedFiles: ["src/telemetry.ts"],
      brief: "Set v = 2",
      fixtureCmd: "m1-check",
      maxUsd: 0.5,
      maxTurns: 4,
    });
    assert.equal(spawned.status, "running");

    const waited = await callTool("worker_wait", { ticketIds: ["t1"], mode: "all", timeoutSec: 5 });
    assert.deepEqual(waited.completed, ["t1"]);

    const diff0 = await callTool("worker_diff", { ticketId: "t1" });
    assert.match(diff0.patch, /\+export const v = 1;/);

    const test0 = await callTool("worker_test", { ticketId: "t1", testCmd: "m1-check" });
    assert.equal(test0.exitCode, 1);

    await callTool("worker_repair", {
      ticketId: "t1",
      feedback: "Expected v = 2",
      failingFixture: "m1-check",
      maxUsd: 0.5,
    });
    await callTool("worker_wait", { ticketIds: ["t1"], mode: "all", timeoutSec: 5 });
    const test1 = await callTool("worker_test", { ticketId: "t1", testCmd: "m1-check" });
    assert.equal(test1.exitCode, 0);

    const accepted = await callTool("worker_accept", { ticketId: "t1" });
    assert.equal(accepted.applied, true);
    assert.equal(readFileSync(join(lead, "src/telemetry.ts"), "utf8"), "export const v = 2;\n");

    const status = await callTool("budget_status", {});
    assert.equal(status.reservedUsd, 0);

    // Worker-swap replay reproduces the exact original base tree SHA (v = 0), not accepted v = 2!
    const swap = await replayWorkerSwap({
      broker,
      ticketId: "t1",
      alternateTier: "frontier",
      stateDir: state,
      fixture,
      driver: async attempt => {
        const before = readFileSync(join(attempt.worktreePath, "src/telemetry.ts"), "utf8");
        assert.equal(before, "export const v = 0;\n");
        await attempt.meter("swap_call", 0.1, async () => ({ value: null, actualUsd: 0.04 }));
        writeFileSync(join(attempt.worktreePath, "src/telemetry.ts"), "export const v = 2;\n");
      },
    });
    assert.equal(swap.baseTreeSha, spawned.baseTreeSha);
    assert.equal(swap.originalPatchDigest,diff0.digest);
    assert.equal(swap.originalLastTestExit,1);
    assert.equal(swap.originalTier, "cheap");
    assert.equal(swap.alternateTier, "frontier");
    assert.equal(swap.alternateTestExit, 0);
    assert.equal(swap.alternateSpentUsd, 0.04);
  } finally {
    rl.close();
    clientToServer.end();
    await server.close();
  }
});

test("MCP binds caller role at attachment, hides forbidden tools, and survives null requests", async t=>{
  const budget = new Budget(":memory:",{arm:"solo",capUsd:1,capWallSec:60,rateCardDate:"2026-12-28"});
  t.after(()=>budget.close());
  const broker = new Broker(".",".",budget,async()=>{},new Map());
  for (const role of ["lead","worker:untrusted"]) {
    const input = new PassThrough(), output = new PassThrough();
    const server = attachMcpServer(broker,input,output,role);
    const replies = [];
    output.on("data",bytes=>replies.push(JSON.parse(bytes)));
    input.write("null\n");
    input.write(JSON.stringify({id:1,jsonrpc:"2.0",method:"tools/list"})+"\n");
    input.write(JSON.stringify({id:2,jsonrpc:"2.0",method:"tools/call",
      params:{name:"worker_status",arguments:{ticketId:"x",role:"lead"}}})+"\n");
    await server.close();
    assert.equal(replies[0].error.code,-32600);
    assert.deepEqual(replies[1].result.tools.map(t=>t.name),role==="lead"?["budget_status"]:[]);
    assert.equal(replies[2].result.isError,true);
    assert.match(replies[2].result.content[0].text,/forbidden/);
  }
});

test("MCP responds to ping and budget_status concurrently while worker_wait is blocking", async t => {
  const root = mkdtempSync(join(tmpdir(), "traffic-mcp-conc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lead = join(root, "lead");
  const state = join(root, "private");
  mkdirSync(join(lead, "src"), { recursive: true });
  mkdirSync(state, { recursive: true });
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: lead });
  writeFileSync(join(lead, "src/types.ts"), "export type Id = string;\n");
  writeFileSync(join(lead, "src/telemetry.ts"), "export const v = 0;\n");

  const budget = new Budget(join(state, "run.db"), {
    arm: "hybrid",
    capUsd: 5,
    capWallSec: 600,
    rateCardDate: "2026-12-28",
  });
  t.after(() => budget.close());
  const gate = Promise.withResolvers();
  const broker = new Broker(
    lead,
    state,
    budget,
    async () => {
      await gate.promise;
    },
    new Map([["m1-check", async () => ({ exitCode: 0, stdout: "ok" })]]),
  );
  const input = new PassThrough();
  const output = new PassThrough();
  const server = attachMcpServer(broker, input, output, "lead");
  const rl = createInterface({ input: output });
  const received = [];
  rl.on("line", line => received.push(JSON.parse(line)));
  try {
    input.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "worker_spawn",
        arguments: {
          ticketId: "slow1",
          module: "M1",
          ownedFiles: ["src/telemetry.ts"],
          brief: "slow worker",
          fixtureCmd: "m1-check",
          maxUsd: 0.5,
          maxTurns: 2,
        },
      },
    }) + "\n");
    // Wait for spawn reply
    while (received.length < 1) await new Promise(r => setTimeout(r, 10));
    // Start blocking worker_wait (id=2), then immediately send ping (id=3)
    input.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "worker_wait", arguments: { ticketIds: ["slow1"], mode: "all", timeoutSec: 10 } },
    }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }) + "\n");
    while (!received.some(m => m.id === 3)) await new Promise(r => setTimeout(r, 10));
    // Ping MUST resolve BEFORE worker_wait finishes!
    assert.ok(!received.some(m => m.id === 2));
    gate.resolve();
    while (!received.some(m => m.id === 2)) await new Promise(r => setTimeout(r, 10));
    const waitReply = received.find(m => m.id === 2);
    assert.deepEqual(waitReply.result.structuredContent.completed, ["slow1"]);
  } finally {
    gate.resolve();
    rl.close();
    input.end();
    await server.close();
  }
});
