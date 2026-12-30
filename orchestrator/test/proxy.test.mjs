import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Budget } from "../dist/budget.js";
import { startMeteringProxy } from "../dist/proxy.js";
import { DEFAULT_RATE_CARD, estimateCeilingUsd, priceUsageUsd } from "../dist/rate-card.js";

function setupBudget(t, capUsd = 5) {
  const dir = mkdtempSync(join(tmpdir(), "traffic-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const budget = new Budget(join(dir, "run.db"), {
    arm: "hybrid",
    capUsd,
    capWallSec: 600,
    rateCardDate: DEFAULT_RATE_CARD.date,
  });
  t.after(() => budget.close());
  return budget;
}

async function startUpstream(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

test("rate card prices cached and reasoning tokens upward to exact microdollars", () => {
  const usage = { inputTok: 1000, cacheReadTok: 2000, cacheWriteTok: 500, outputTok: 400, reasoningTok: 600 };
  const priced = priceUsageUsd(DEFAULT_RATE_CARD, "gpt-5.4", usage);
  // 1000*2.5 + 2000*0.25 + 500*2.5 + 400*15 + 600*15 = 2500 + 500 + 1250 + 6000 + 9000 = 19250 microUSD
  assert.equal(priced.microUsd, 19250);
  assert.equal(priced.usd, 0.01925);

  // Fractional microdollar must round UP
  const tiny = priceUsageUsd(DEFAULT_RATE_CARD, "gpt-5.4-mini", {
    inputTok: 1, cacheReadTok: 0, cacheWriteTok: 0, outputTok: 0, reasoningTok: 0,
  });
  assert.equal(tiny.microUsd, 1);
});

test("proxy meters Anthropic & OpenAI SSE streams and rejects auth/subagents", async t => {
  let seenAnthropic = 0;
  const upstreamUrl = await startUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (req.url === "/v1/responses" && body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`);
      res.write(`data: ${JSON.stringify({
        type: "response.completed",
        response: {
          usage: {
            input_tokens: 3000,
            input_tokens_details: { cached_tokens: 2000 },
            output_tokens: 1000,
            output_tokens_details: { reasoning_tokens: 600 },
          },
        },
      })}\n\n`);
      res.end();
      return;
    }

    if (req.url === "/v1/messages" && body.stream) {
      seenAnthropic += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: message_start\ndata: ${JSON.stringify({
        message: { usage: { input_tokens: 1000, cache_read_input_tokens: 500, cache_creation_input_tokens: 200, output_tokens: 0 } },
      })}\n\n`);
      if (body.simulate_blocked_response) {
        res.write(`event: content_block_start\ndata: ${JSON.stringify({
          content_block: { type: "tool_use", name: "Agent" },
        })}\n\n`);
      } else {
        res.write(`event: message_delta\ndata: ${JSON.stringify({
          usage: { output_tokens: 300, thinking_tokens: 100 },
        })}\n\n`);
        res.write("event: message_stop\ndata: {}\n\n");
      }
      res.end();
      return;
    }

    if (req.url === "/v1/chat/completions" && body.simulate_disconnect) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`);
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      usage: { prompt_tokens: 100, completion_tokens: 50 },
      choices: [{ message: { content: "ok" } }],
    }));
  });

  const budget = setupBudget(t, 5);
  const proxy = await startMeteringProxy({ runId: "run1", budget, upstreamBaseUrl: upstreamUrl });
  t.after(() => proxy.close());
  const leadTok = proxy.issueToken("lead");

  // 1. Missing or forged auth rejected (401), ignoring X-Eval-Role
  const unauth = await fetch(proxy.url + "/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Eval-Role": "lead" },
    body: JSON.stringify({ model: "gpt-5.4", max_output_tokens: 100 }),
  });
  assert.equal(unauth.status, 401);

  // 2. OpenAI SSE cached + reasoning exact metering
  const oaiRes = await fetch(proxy.url + "/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${leadTok}` },
    body: JSON.stringify({ model: "gpt-5.4", stream: true, max_output_tokens: 1500 }),
  });
  assert.equal(oaiRes.status, 200);
  await oaiRes.text();
  const expectedOai = priceUsageUsd(DEFAULT_RATE_CARD, "gpt-5.4", {
    inputTok: 1000, cacheReadTok: 2000, cacheWriteTok: 0, outputTok: 400, reasoningTok: 600,
  }).usd;

  // 3. Anthropic SSE exact metering
  const antRes = await fetch(proxy.url + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${leadTok}` },
    body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, max_tokens: 1000 }),
  });
  assert.equal(antRes.status, 200);
  await antRes.text();
  const expectedAnt = priceUsageUsd(DEFAULT_RATE_CARD, "claude-sonnet-4-6", {
    inputTok: 1000, cacheReadTok: 500, cacheWriteTok: 200, outputTok: 300, reasoningTok: 100,
  }).usd;

  // 4. Native subagent blocked in request (403, $0 cost)
  const blkReq = await fetch(proxy.url + "/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${leadTok}` },
    body: JSON.stringify({
      model: "gpt-5.4",
      tools: [{ type: "function", function: { name: "spawn_agent" } }],
      max_output_tokens: 100,
    }),
  });
  assert.equal(blkReq.status, 403);

  // 5. Native subagent blocked mid-SSE response
  const blkResp = await fetch(proxy.url + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${leadTok}` },
    body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, max_tokens: 100, simulate_blocked_response: true }),
  });
  const blkText = await blkResp.text();
  assert.match(blkText, /native_subagent_blocked/);
  assert.equal(seenAnthropic, 2);

  // 6. Mid-stream disconnect without usage settles conservatively at ceilingUsd
  const discBody = JSON.stringify({ model: "gpt-5.4", stream: true, max_completion_tokens: 200, simulate_disconnect: true });
  const discCeil = estimateCeilingUsd(DEFAULT_RATE_CARD, "gpt-5.4", Buffer.byteLength(discBody), 200);
  const discRes = await fetch(proxy.url + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${leadTok}` },
    body: discBody,
  });
  assert.equal(discRes.status, 200);
  await discRes.text();

  const calls = budget.listProxyCalls();
  assert.equal(calls.length, 5);
  assert.equal(calls[0].costUsd, expectedOai);
  assert.equal(calls[1].costUsd, expectedAnt);
  assert.equal(calls[2].blockedNativeTool, true);
  assert.equal(calls[2].costUsd, 0);
  assert.equal(calls[3].blockedNativeTool, true);
  assert.equal(calls[4].costUsd, discCeil);
  assert.equal(budget.blockedTools().length, 2);
  assert.equal(budget.status().reservedUsd, 0);
});

test("three concurrent proxy requests cannot overspend the shared cap", async t => {
  const upstreamUrl = await startUpstream(t, async (_req, res) => {
    await new Promise(resolve => setTimeout(resolve, 60));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 50 } }));
  });
  const body = JSON.stringify({ model: "gpt-5.4", max_output_tokens: 200 });
  const oneCeil = estimateCeilingUsd(DEFAULT_RATE_CARD, "gpt-5.4", Buffer.byteLength(body), 200);
  // Allow exactly 2 concurrent reservations, reject the 3rd with 402
  const budget = setupBudget(t, Math.round(oneCeil * 2.1 * 1e6) / 1e6);
  const proxy = await startMeteringProxy({ runId: "run2", budget, upstreamBaseUrl: upstreamUrl });
  t.after(() => proxy.close());
  const tok = proxy.issueToken("lead");

  const results = await Promise.all([1, 2, 3].map(() =>
    fetch(proxy.url + "/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tok}` },
      body,
    }).then(r => r.status),
  ));
  assert.deepEqual(results.sort(), [200, 200, 402]);
  assert.ok(budget.status().spentUsd <= budget.status().capUsd);
  assert.equal(budget.status().reservedUsd, 0);
});

function post(proxy,token,path,payload) {
  return fetch(proxy.url + path,{
    method:"POST",headers:{authorization:"Bearer "+token,
      "x-eval-role":"worker:spoofed","x-api-key":"ignored-client-header"},
    body:JSON.stringify({model:"gpt-5.4",...payload}),
  });
}

test("missing, partial and malformed usage stay incomplete; over-ceiling evidence survives settlement", async t => {
  const budget = setupBudget(t);
  const upstreamBaseUrl = await startUpstream(t,async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === "/v1/messages") {
      res.writeHead(200,{"content-type":"text/event-stream"});
      res.end('event: message_start\ndata: {"message":{"usage":{"input_tokens":500,"output_tokens":0}}}\n\n');
    } else {
      res.writeHead(200,{"content-type":"application/json"});
      res.end(JSON.stringify(body.response));
    }
  });
  const proxy = await startMeteringProxy({runId:"missing",budget,upstreamBaseUrl});
  t.after(()=>proxy.close());
  const token = proxy.issueToken("lead");
  const expected = [];
  for (const response of [
    {}, {usage:{}}, {usage:{input_tokens:5,output_tokens:-1}},
    {usage:{input_tokens:2,output_tokens:1,output_tokens_details:{reasoning_tokens:2}}},
    {usage:{input_tokens:1,output_tokens:5,input_tokens_details:{cached_tokens:2}}},
    {model:"gpt-5.4-mini",usage:{input_tokens:2,output_tokens:2}},
  ]) {
    const res = await post(proxy,token,"/v1/responses",{response});
    assert.equal(res.status,502);
    expected.push((await res.json()).error);
    assert.equal(budget.status().reservedUsd,0);
  }
  assert.deepEqual(expected,["missing_usage","invalid_response","invalid_response",
    "invalid_response","invalid_response","model_mismatch"]);
  const partial = await post(proxy,token,"/v1/messages",{model:"claude-sonnet-4-6",stream:true});
  assert.match(await partial.text(),/missing_usage/);
  expected.push("missing_usage");
  const implausible = await post(proxy,token,"/v1/responses",{
    max_output_tokens:1,response:{usage:{input_tokens:5,output_tokens:20}},
  });
  assert.equal((await implausible.json()).error,"invalid_response");
  expected.push("invalid_response");
  const excess = await post(proxy,token,"/v1/responses",{
    max_output_tokens:1,response:{usage:{input_tokens:123456,output_tokens:1}},
  });
  assert.equal(excess.status,502);
  assert.equal((await excess.json()).error,"over_ceiling");
  expected.push("over_ceiling");
  const calls = budget.listProxyCalls();
  assert.deepEqual(calls.map(row=>row.outcome),expected);
  assert.ok(calls.every(row=>row.costUsd === row.ceilingUsd));
  assert.ok(calls.at(-1).measuredUsd > calls.at(-1).costUsd);
  assert.ok(budget.meteringIssues("missing").includes("over_ceiling"));
  assert.equal((await post(proxy,token,"/v1/responses",{})).status,402);
  assert.equal(budget.status().reservedUsd,0);
});

test("split SSE names, multiline tool events, nested responses and legacy calls cannot leak to the client", async t => {
  const budget = setupBudget(t);
  let mode = 0;
  const upstreamBaseUrl = await startUpstream(t,async (req,res)=>{
    for await (const _ of req) { /* drain */ }
    if (mode===0) {
      res.writeHead(200,{"content-type":"text/event-stream"});
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"spawn_"}}]}}]}\n\n');
      res.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"agent"}}]}}]}\n\n');
    } else if (mode===1) {
      res.writeHead(200,{"content-type":"text/event-stream"});
      res.write('event: response.output_item.added\r\ndata: {"item":\r\ndata: {"type":"function_call","name":"delegate');
      await new Promise(resolve=>setTimeout(resolve,5));
      res.end('_task"}}\r\n\r\n');
    } else {
      res.writeHead(200,{"content-type":"application/json"});
      const usage = {input_tokens:50,output_tokens:20};
      res.end(JSON.stringify(mode===2
        ? {response:{usage,output:[{type:"function_call",name:"mcp__cli__spawn_agent"}]}}
        : {usage,choices:[{message:{function_call:{name:"TeamCreate"}}}]}));
    }
  });
  const proxy = await startMeteringProxy({runId:"tools",budget,upstreamBaseUrl});
  t.after(()=>proxy.close());
  const token = proxy.issueToken("lead");
  for (const path of ["/v1/chat/completions","/v1/responses","/v1/responses","/v1/chat/completions"]) {
    const response = await post(proxy,token,path,{stream:mode<2});
    const text = await response.text();
    assert.match(text,/native_subagent_blocked/);
    assert.doesNotMatch(text,/tool_calls|function_call|output_item/);
    mode++;
  }
  assert.deepEqual(budget.blockedTools().map(row=>row.tool),
    ["spawn_agent","delegate_task","mcp__cli__spawn_agent","TeamCreate"]);
  assert.deepEqual(budget.listProxyCalls().map(row=>row.outcome),
    ["missing_usage","missing_usage","measured","measured"]);
});

test("scoped model, default output bound, expired rounds and forged role headers", async t=>{
  const budget = setupBudget(t);
  const seen = [];
  const upstreamBaseUrl = await startUpstream(t,async (req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({body:JSON.parse(Buffer.concat(chunks)),headers:req.headers});
    res.end(JSON.stringify({usage:{input_tokens:5,output_tokens:3}}));
  });
  const proxy = await startMeteringProxy({runId:"roles",budget,upstreamBaseUrl,defaultMaxOutputTokens:55});
  t.after(()=>proxy.close());
  budget.open("id","M1","cheap","base",["src/telemetry.ts"],"sha",3,0.2);
  const token = proxy.issueToken("worker:id","gpt-5.4-mini");
  assert.throws(()=>proxy.issueToken("worker:no_such_ticket"));
  const postWorker = payload => post(proxy,token,"/v1/responses",{model:"gpt-5.4-mini",...payload});
  assert.equal((await postWorker({model:"gpt-5.4"})).status,403);
  for (const body of [{max_output_tokens:0},{max_output_tokens:-1},{n:2},{max_tokens:2,max_output_tokens:1}]) {
    assert.equal((await postWorker(body)).status,400);
  }
  assert.equal(seen.length,0);
  assert.equal((await postWorker({})).status,200);
  assert.equal(seen[0].body.max_output_tokens,55);
  assert.equal(seen[0].headers["x-eval-role"],"worker:id");
  assert.equal(seen[0].headers["x-api-key"],undefined);
  assert.equal(seen[0].headers.authorization,undefined);
  assert.equal(budget.ticket("id").turnsUsed,1);
  budget.finish("id","ready","sha","patch",false);
  budget.repair("id","feedback",0.2);
  assert.equal((await postWorker({})).status,401);
  const next = proxy.issueToken("worker:id");
  await proxy.revokeToken(next);
  assert.equal((await post(proxy,next,"/v1/responses",{})).status,401);
  assert.equal(seen.length,1);
  budget.finish("id","failed","sha","patch",false);
  assert.equal(budget.status().reservedUsd,0);
});

test("terminal usage cannot be replaced, erased or trusted before the stream finishes",async t=>{
  const budget = setupBudget(t);
  const frames = [
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":65}}}\n\n' +
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":0,"output_tokens":0}}}\n\n',
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":5,"total_tokens":999}}}\n\n',
    'event: message_start\ndata: {"message":{"usage":{"input_tokens":12}}}\n\n' +
      'event: message_delta\ndata: {"usage":{"output_tokens":1}}\n\n',
    'data: {"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\n',
    'data: {"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
  ];
  const upstreamBaseUrl = await startUpstream(t,async (req,res)=>{
    for await (const _ of req) { /* drain */ }
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.end(frames.shift());
  });
  const proxy = await startMeteringProxy({runId:"terminal",budget,upstreamBaseUrl});
  t.after(()=>proxy.close());
  const token = proxy.issueToken("lead");
  for (const path of ["responses","responses","responses","messages","chat/completions","chat/completions"]) {
    const res = await post(proxy,token,"/v1/"+path,{stream:true});
    const body = await res.text();
    if (frames.length) {
      assert.match(body,/event: error/);
      assert.doesNotMatch(body,/response.completed/);
    } else assert.match(body,/\[DONE\]/);
  }
  assert.deepEqual(budget.listProxyCalls().map(row=>row.outcome),
    ["invalid_response","missing_usage","invalid_response","missing_usage","missing_usage","measured"]);
});

test("closing a proxy drains an in-flight timeout and records the unresolved upstream once",async t=>{
  const budget = setupBudget(t);
  const started = Promise.withResolvers();
  const upstreamBaseUrl = await startUpstream(t,async (req,res)=>{
    for await (const _ of req) { /* drain */ }
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.write('data: {"type":"response.output_text.delta","delta":"partial"}\n\n');
    started.resolve();
  });
  const proxy = await startMeteringProxy({runId:"cleanup",budget,upstreamBaseUrl,upstreamTimeoutMs:300});
  const token = proxy.issueToken("lead");
  const request = post(proxy,token,"/v1/responses",{stream:true}).then(r=>r.text()).catch(()=>null);
  await started.promise;
  assert.ok(budget.status().reservedUsd>0);
  await Promise.all([proxy.close(),request]);
  assert.equal(budget.listProxyCalls().length,1);
  assert.equal(budget.listProxyCalls()[0].outcome,"upstream_error");
  assert.equal(budget.status().reservedUsd,0);
});

test("host upstreamHeaders, dated model snapshots, and chat stream_options injection work safely", async t => {
  const seen = [];
  const upstreamBaseUrl = await startUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    seen.push({ url: req.url, headers: req.headers, body });
    if (req.url === "/v1/chat/completions" && body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ model: "gpt-5.4-2026-03-05", choices: [{ delta: { content: "ok" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ model: "gpt-5.4-2026-03-05", usage: { prompt_tokens: 40, completion_tokens: 10 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.url === "/v1/messages") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        model: "claude-sonnet-4-6-20260217",
        usage: { input_tokens: 50, output_tokens: 20 },
        content: [{ type: "text", text: "ok" }],
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      model: "gpt-5.4-turbo",
      usage: { input_tokens: 10, output_tokens: 5 },
    }));
  });

  const budget = setupBudget(t, 5);
  const proxy = await startMeteringProxy({
    runId: "live-ready",
    budget,
    upstreamBaseUrl,
    upstreamHeaders: { authorization: "Bearer host-secret-key", "x-api-key": "host-anthropic-key" },
  });
  t.after(() => proxy.close());
  const token = proxy.issueToken("lead");

  // 1. Streaming chat completions auto-injects stream_options.include_usage and accepts dated snapshot
  const chatRes = await post(proxy, token, "/v1/chat/completions", { stream: true, max_completion_tokens: 100 });
  assert.equal(chatRes.status, 200);
  await chatRes.text();
  assert.equal(seen[0].headers["authorization"], "Bearer host-secret-key");
  assert.equal(seen[0].headers["x-api-key"], "host-anthropic-key");
  assert.equal(seen[0].headers["x-eval-role"], "lead");
  assert.deepEqual(seen[0].body.stream_options, { include_usage: true });

  // 2. Anthropic dated snapshot (YYYYMMDD) accepted
  const antRes = await fetch(proxy.url + "/v1/messages", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-api-key": "client-forged" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 100 }),
  });
  assert.equal(antRes.status, 200);
  await antRes.json();
  assert.equal(seen[1].headers["x-api-key"], "host-anthropic-key");

  // 3. Non-date variant suffix (e.g. gpt-5.4-turbo) STILL rejected as model_mismatch
  const badRes = await post(proxy, token, "/v1/responses", { max_output_tokens: 100 });
  assert.equal(badRes.status, 502);
  assert.equal((await badRes.json()).error, "model_mismatch");
  assert.deepEqual(budget.listProxyCalls().map(c => c.outcome), ["measured", "measured", "model_mismatch"]);
});

test("proxy handles ?beta=true, anthropic-beta, response.incomplete, null details, previous_response_id, and modelUpstreams", async t => {
  const seenA = [];
  const seenB = [];
  const upA = await startUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seenA.push({ url: req.url, beta: req.headers["anthropic-beta"] });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      model: "claude-sonnet-4-6",
      usage: { input_tokens: 40, output_tokens: 15 },
      content: [{ type: "text", text: "ok" }],
    }));
  });
  const upB = await startUpstream(t, async (req, res) => {
    for await (const _ of req) { /* drain */ }
    seenB.push(req.url);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({
      type: "response.incomplete",
      response: {
        model: "gpt-5.4",
        usage: {
          input_tokens: 50,
          input_tokens_details: { cached_tokens: null },
          output_tokens: 20,
          output_tokens_details: { reasoning_tokens: null },
        },
      },
    })}\n\n`);
    res.end();
  });

  const budget = setupBudget(t, 5);
  const proxy = await startMeteringProxy({
    runId: "multi-up",
    budget,
    upstreamBaseUrl: upA,
    modelUpstreams: { "gpt-5.4": { baseUrl: upB } },
  });
  t.after(() => proxy.close());
  const tok = proxy.issueToken("lead");

  // 1. Anthropic ?beta=true + anthropic-beta header + x-api-key auth
  const r1 = await fetch(proxy.url + "/v1/messages?beta=true", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": tok, "anthropic-beta": "prompt-caching-2024-07-31" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 50 }),
  });
  assert.equal(r1.status, 200);
  await r1.json();
  assert.equal(seenA[0].url, "/v1/messages?beta=true");
  assert.equal(seenA[0].beta, "prompt-caching-2024-07-31");

  // 2. OpenAI routed to upB + response.incomplete + null token details
  const r2 = await fetch(proxy.url + "/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + tok },
    body: JSON.stringify({ model: "gpt-5.4", stream: true, max_output_tokens: 50 }),
  });
  assert.equal(r2.status, 200);
  await r2.text();
  assert.equal(seenB.length, 1);

  // 3. Stateful previous_response_id rejected cleanly pre-dispatch (400, zero budget bricking)
  const r3 = await fetch(proxy.url + "/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + tok },
    body: JSON.stringify({ model: "gpt-5.4", previous_response_id: "resp_123", max_output_tokens: 50 }),
  });
  assert.equal(r3.status, 400);
  assert.deepEqual(budget.listProxyCalls().map(c => c.outcome), ["measured", "measured"]);
});

test("Anthropic SSE stream with null cache/usage fields meters cleanly without crashing", async t => {
  const upstreamUrl = await startUpstream(t, async (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: 120,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            output_tokens: 0,
          },
        },
      })}\n\n`,
    );
    res.write(
      `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        usage: {
          input_tokens: null,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          output_tokens: 35,
        },
      })}\n\n`,
    );
    res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
    res.end();
  });
  const budget = setupBudget(t, 5);
  const proxy = await startMeteringProxy({ runId: "anth-null", budget, upstreamBaseUrl: upstreamUrl });
  t.after(() => proxy.close());
  const tok = proxy.issueToken("lead");
  const res = await fetch(proxy.url + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": tok },
    body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, max_tokens: 100 }),
  });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.doesNotMatch(body, /invalid_response/);
  const calls = budget.listProxyCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].outcome, "measured");
  assert.equal(calls[0].inputTok, 120);
  assert.equal(calls[0].outputTok, 35);
});
