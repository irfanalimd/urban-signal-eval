#!/usr/bin/env node
/**
 * Local coding sandbox (`npm run sim`): compiles your `src/` TypeScript controller,
 * drives the real sandboxed `dist/runner.mjs` over NDJSON against the built-in JS
 * city engine on all 3 public cities, prints an instant 0-100 score, and saves 3D replays.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FREE_SPEED,
  MIN_GREEN,
  MAX_GREEN,
  buildDistrictModel,
  fixedController,
  loadPublicDistricts,
  recordLocalTrpl,
  runLocalSimulation,
  runLocalSimulationAsync,
} from "./local-engine.mjs";

const viewerDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
const repoRoot = resolve(viewerDir, "..");
const kitRoot = existsSync(join(repoRoot, "candidate", "eval.json"))
  ? join(repoRoot, "candidate")
  : repoRoot;

function buildTopologyFrame(model) {
  const { district, junctions, edges, entryEdges, exitEdges, junctionMovements } = model;
  const entrySet = new Set(entryEdges);
  return {
    schemaVersion: "3.0",
    tick: 0,
    edges: edges.map((eid) => ({
      edgeId: eid,
      lengthM: district.meta.lengths[eid],
      freeSpeedMps: FREE_SPEED,
      isEntry: entrySet.has(eid),
      isExit: exitEdges.has(eid),
      lanes: [`${eid}_0`, `${eid}_1`, `${eid}_2`],
    })),
    junctions: junctions.map((jid) => ({
      junctionId: jid,
      incomingEdges: [...district.meta.specs[jid].in],
      outgoingEdges: [...district.meta.specs[jid].out],
      movements: junctionMovements[jid].map((m) => ({
        fromLane: m.fromLane,
        toLane: m.toLane,
        fromEdge: m.fromEdge,
        toEdge: m.toEdge,
        turn: m.turn,
        phase: m.phase,
      })),
      initialPhase: 0,
      minGreenSec: [...MIN_GREEN],
      maxGreenSec: [...MAX_GREEN],
      yellowSec: 2,
      allRedSec: 3,
      starveLimitSec: 150,
    })),
  };
}

class RunnerProcess {
  constructor(runnerPath) {
    this.proc = spawn(
      process.execPath,
      [
        "--permission",
        "--no-warnings",
        "--disallow-code-generation-from-strings",
        "--disable-proto=throw",
        "--frozen-intrinsics",
        "--max-old-space-size=192",
        runnerPath,
      ],
      { cwd: kitRoot, stdio: ["pipe", "pipe", "pipe"] },
    );
    this.buf = "";
    this.queue = [];
    this.waiter = null;
    this.rejecter = null;
    this.stderr = "";
    this.exited = false;
    this.exitCode = null;
    this.proc.stdin.on("error", () => {});
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          const err = new Error(`E_PROTOCOL_MALFORMED: non-JSON output from controller (${line.slice(0, 80)})`);
          if (this.rejecter) {
            const rej = this.rejecter;
            this.waiter = null;
            this.rejecter = null;
            rej(err);
          } else {
            this.queue.push({ __parseError: err });
          }
          this.close();
          return;
        }
        if (this.waiter) {
          const w = this.waiter;
          this.waiter = null;
          this.rejecter = null;
          w(parsed);
        } else {
          this.queue.push(parsed);
        }
      }
    });
    this.proc.stderr.on("data", (c) => {
      this.stderr += c.toString("utf8");
    });
    this.proc.on("exit", (code) => {
      this.exited = true;
      this.exitCode = code;
      if (this.rejecter) {
        const rej = this.rejecter;
        this.waiter = null;
        this.rejecter = null;
        rej(new Error(`Controller exited (${code}): ${this.stderr.trim()}`));
      }
    });
  }

  nextLine() {
    if (this.queue.length) {
      const item = this.queue.shift();
      return item && item.__parseError ? Promise.reject(item.__parseError) : Promise.resolve(item);
    }
    if (this.exited) {
      return Promise.reject(new Error(`Controller exited (${this.exitCode}): ${this.stderr.trim()}`));
    }
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        this.rejecter = null;
        rej(new Error("Controller timed out"));
      }, 10_000);
      this.waiter = (msg) => {
        clearTimeout(timer);
        res(msg);
      };
      this.rejecter = (err) => {
        clearTimeout(timer);
        rej(err);
      };
    });
  }

  send(obj) {
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
    return this.nextLine();
  }

  close() {
    try {
      this.proc.stdin.end();
      this.proc.kill();
    } catch {}
  }
}

async function runCandidateEpisode(model, runnerPath, { disrupted, recordTrpl }) {
  const proc = new RunnerProcess(runnerPath);
  try {
    const topology = buildTopologyFrame(model);
    const ready = await proc.send({ type: "init", mode: "full", topology });
    if (ready.type !== "ready") throw new Error(`Init failed: ${JSON.stringify(ready)}`);

    const prevTransit = new Map();

    return await runLocalSimulationAsync(
      model,
      async (snap) => {
        const generation = Math.floor(snap.tick / 60);
        const full = snap.tick % 60 === 0;
        const rev = Math.floor((snap.tick % 60) / 5);
        if (full) prevTransit.clear();

        const laneDeltas = Object.entries(snap.lanes).map(([laneId, ln]) => ({
          laneId,
          revision: rev,
          vehicles: ln.vehicles,
          halted: ln.halted,
          meanSpeedMps: ln.meanSpeed,
        }));
        const outsideDeltas = model.entryEdges.map((edgeId) => ({
          edgeId,
          revision: rev,
          outsidePeople: snap.outside[edgeId] || 0,
        }));
        const transitEvents = [];
        const currentIds = new Set();
        for (const v of Object.values(snap.transit)) {
          const vid = `T_${v.id}`;
          currentIds.add(vid);
          transitEvents.push({
            vehicleId: vid,
            kind: v.kind,
            revision: rev,
            laneId: v.laneId,
            positionM: Number(v.pos.toFixed(2)),
            people: v.people,
          });
          prevTransit.set(vid, v);
        }
        if (!full) {
          for (const [vid, prev] of [...prevTransit.entries()]) {
            if (!currentIds.has(vid)) {
              transitEvents.push({
                vehicleId: vid,
                kind: prev.kind,
                revision: rev,
                laneId: null,
                positionM: 0,
                people: prev.people,
              });
              prevTransit.delete(vid);
            }
          }
        }
        const signals = model.junctions.map((junctionId) => ({
          junctionId,
          phase: snap.signals[junctionId].phase,
          ageSec: snap.signals[junctionId].age,
          legalPhases: snap.signals[junctionId].legal,
        }));
        const frame = {
          tick: snap.tick,
          generation,
          full,
          laneDeltas,
          outsideDeltas,
          transitEvents,
          signals,
        };
        const reply = await proc.send({ type: "tick", frame });
        if (reply.type !== "action" || reply.tick !== snap.tick || !reply.actions) {
          throw new Error(`E_PROTOCOL_MALFORMED: invalid controller reply at t=${snap.tick}`);
        }
        for (const jid of model.junctions) {
          const choice = reply.actions[jid];
          if (!snap.signals[jid].legal.includes(choice)) {
            throw new Error(
              `E_ILLEGAL_ACTION at t=${snap.tick} junction ${jid}: chose phase ${choice}, legal=[${snap.signals[jid].legal.join(",")}]`,
            );
          }
        }
        return reply.actions;
      },
      { disrupted, recordTrpl, label: "Your controller" },
    );
  } finally {
    proc.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log("Usage: npm run sim [-- --pair <0|1|2>]");
    console.log("Runs your src/ controller against the local JS traffic sandbox and saves 3D replays.");
    process.exit(0);
  }

  const runNpm = (npmArgs) => {
    if (process.env.npm_execpath) {
      execFileSync(process.execPath, [process.env.npm_execpath, ...npmArgs], { cwd: kitRoot, stdio: "inherit" });
    } else {
      execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", npmArgs, {
        cwd: kitRoot,
        stdio: "inherit",
        shell: process.platform === "win32",
      });
    }
  };
  if (!existsSync(join(kitRoot, "node_modules"))) {
    console.log("Installing starter dependencies...");
    runNpm(["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
  }

  console.log("Building your controller...");
  runNpm(["run", "build", "--silent"]);
  const runnerPath = join(kitRoot, "dist", "runner.mjs");

  const districts = loadPublicDistricts();
  const pairArgIdx = args.indexOf("--pair");
  const selected =
    pairArgIdx >= 0 && args[pairArgIdx + 1] !== undefined
      ? [Number(args[pairArgIdx + 1])]
      : [0, 1, 2];

  console.log("\nLocal JS Traffic Sandbox (unofficial — official grading uses SUMO on 18 hidden cities)\n");
  console.log("City               Evening     Fixed (s)   Yours (s)   Delay Cut   Car / Bus / Emerg (s)");
  console.log("-----------------------------------------------------------------------------------------");

  const logDelayRatios = [];
  let replayPair0 = null;

  for (const idx of selected) {
    const dist = districts[idx];
    if (!dist) throw new Error(`Unknown city ${idx} (choose 0, 1, or 2)`);
    const model = buildDistrictModel(dist);
    for (const disrupted of [false, true]) {
      const saveReplay = idx === selected[0] && disrupted;
      const fx = saveReplay
        ? recordLocalTrpl(model, fixedController, { disrupted, label: "Fixed starter" })
        : { metrics: runLocalSimulation(model, fixedController, { disrupted }).metrics };
      const cand = await runCandidateEpisode(model, runnerPath, { disrupted, recordTrpl: saveReplay });

      if (saveReplay) replayPair0 = { yours: cand.trpl, fixed: fx.trpl, name: dist.name };

      const cf = model.freeFlowCost;
      const dRatio = Math.max(1e-6, cand.metrics.cost - cf) / Math.max(1e-6, fx.metrics.cost - cf);
      logDelayRatios.push(Math.log(dRatio));
      const cut = Math.max(0, 100 * (1 - dRatio));
      const bName = (disrupted ? "disrupted" : "ordinary").padEnd(10);
      console.log(
        `${dist.name.padEnd(18)} ${bName}  ${fx.metrics.cost.toFixed(1).padStart(8)}s   ${cand.metrics.cost.toFixed(1).padStart(8)}s   ${cut.toFixed(1).padStart(8)}%   ${cand.metrics.car_s.toFixed(0)} / ${cand.metrics.bus_s.toFixed(0)} / ${cand.metrics.emerg_s.toFixed(0)}`,
      );
    }
  }

  const geomD = Math.exp(logDelayRatios.reduce((a, b) => a + b, 0) / logDelayRatios.length);
  const score = Math.max(0, Math.min(100, 100 * (1 - geomD)));
  console.log("-----------------------------------------------------------------------------------------");
  console.log(`Local Sandbox Score: ${score.toFixed(1)} / 100.0  (0.0 = fixed timers, 100.0 = zero delay)`);
  if (geomD > 1.25) {
    console.log(
      "Tip: Your controller was slower than fixed timers. Check `npm run conformance` — if M1 (telemetry.ts) or M2 (transit.ts) are still starter stubs, policy.ts only sees zeros.",
    );
  }

  if (replayPair0) {
    const outDir = join(viewerDir, ".local-replays");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "your-controller.trpl"), replayPair0.yours);
    writeFileSync(join(outDir, "fixed-starter.trpl"), replayPair0.fixed);
    console.log(`\nSaved 3D replay for ${replayPair0.name} (disrupted). Run \`npm run watch\` to see your controller in 3D!`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
