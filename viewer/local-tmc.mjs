#!/usr/bin/env node
/**
 * Standalone localhost 3D Traffic Control Room server (`npm run play`).
 * Zero Python, zero SUMO — runs directly on Node 22 + any WebGL 2 browser.
 */
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HORIZON,
  buildDistrictModel,
  loadPublicDistricts,
  makeTmcController,
  recordLocalTrpl,
  runLocalSimulation,
} from "./local-engine.mjs";

const WINDOWS = [180, 360, 540, 720, 900, 1080];
const MAX_CLICKS = 4;
const MAX_DIRECTIONS = 3;
const MAX_GATES = 2;
const LOOKBACK = 20;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".trpl": "application/octet-stream",
};

function compareShift(play, neutral) {
  const gainPct = neutral.cost > 0 ? ((neutral.cost - play.cost) / neutral.cost) * 100 : 0;
  const weightedMinutesSaved = ((neutral.mean_s - play.mean_s) * play.people) / 60;
  const noExtraUnfinished = play.unfinished_people <= neutral.unfinished_people;
  return {
    neutral,
    gainPct: Number(gainPct.toFixed(2)),
    weightedMinutesSaved: Number(weightedMinutesSaved.toFixed(1)),
    awards: {
      network: play.cost < neutral.cost && noExtraUnfinished,
      transit: play.bus_s < neutral.bus_s && noExtraUnfinished,
      tail: play.tail_s < neutral.tail_s && noExtraUnfinished,
    },
  };
}

function replayControls(model, commands, disrupted) {
  const directions = {};
  const gates = new Set();
  const byTick = new Map();
  for (const cmd of commands) {
    if (!byTick.has(cmd.tick)) byTick.set(cmd.tick, []);
    byTick.get(cmd.tick).push(cmd);
  }
  let appliedTick = -1;
  const applyAt = (t) => {
    for (const w of WINDOWS) {
      if (w <= t && w > appliedTick) {
        for (const cmd of byTick.get(w) || []) {
          if (cmd.action === "FAVOR_EW" || cmd.action === "FAVOR_NS") {
            const axis = cmd.action === "FAVOR_EW" ? "EW" : "NS";
            if (directions[cmd.target] === axis) delete directions[cmd.target];
            else directions[cmd.target] = axis;
          } else if (cmd.action === "GATE") {
            if (gates.has(cmd.target)) gates.delete(cmd.target);
            else gates.add(cmd.target);
          }
        }
        appliedTick = w;
      }
    }
  };
  const baseCtrl = makeTmcController(model, () => ({ directions, gates }));
  return (snap) => {
    applyAt(snap.tick);
    return baseCtrl(snap);
  };
}

class LocalTmcSession {
  constructor() {
    this.districts = loadPublicDistricts();
    this.models = this.districts.map(buildDistrictModel);
    this.pair = 0;
    this.disrupted = true;
    this.revision = 0;
    this.neutralCache = new Map();
    this.resetSession([]);
  }

  get model() {
    return this.models[this.pair];
  }

  get district() {
    return this.districts[this.pair];
  }

  neutralMetrics(pair, disrupted) {
    const key = `${pair}:${disrupted ? 1 : 0}`;
    if (!this.neutralCache.has(key)) {
      const m = this.models[pair];
      const ctrl = makeTmcController(m, () => ({ directions: {}, gates: new Set() }));
      const res = runLocalSimulation(m, ctrl, { disrupted });
      this.neutralCache.set(key, res.metrics);
    }
    return this.neutralCache.get(key);
  }

  resetSession(prefixCommands) {
    this.commands = [...prefixCommands];
    this.directions = {};
    this.gates = new Set();
    this.windowIdx = 0;
    this.clicksLeft = MAX_CLICKS;
    this.done = false;
    this.resultMetrics = null;
    this.pairCheck = null;
    this.recordings = null;
    this.history = [];
    this.revision += 1;

    // Replay prefix commands (used by rewind)
    let advances = 0;
    for (const cmd of this.commands) {
      if (cmd.action === "ADVANCE") {
        advances++;
      } else if (cmd.action === "FAVOR_EW" || cmd.action === "FAVOR_NS") {
        const axis = cmd.action === "FAVOR_EW" ? "EW" : "NS";
        if (this.directions[cmd.target] === axis) delete this.directions[cmd.target];
        else this.directions[cmd.target] = axis;
      } else if (cmd.action === "GATE") {
        if (this.gates.has(cmd.target)) this.gates.delete(cmd.target);
        else this.gates.add(cmd.target);
      }
    }
    this.windowIdx = advances;
    this._simulateToCurrentPause();
  }

  _simulateToCurrentPause() {
    const stopAt = this.windowIdx < WINDOWS.length ? WINDOWS[this.windowIdx] : HORIZON;
    const clipStart = Math.max(0, stopAt - LOOKBACK);
    const clipFrames = [];
    const clipDecisions = [];
    const history = [];

    const ctrl = replayControls(this.model, this.commands, this.disrupted);
    const res = runLocalSimulation(this.model, ctrl, {
      disrupted: this.disrupted,
      stopAtSecond: stopAt,
      onTick: (tick, snap, applied) => {
        if (WINDOWS.includes(tick) && tick < stopAt) {
          const busTotal = Object.values(snap.transit)
            .filter((v) => v.kind === "bus")
            .reduce((a, v) => a + v.people, 0);
          history.push({
            tick,
            halted: Object.values(snap.links).reduce((a, l) => a + l.halted, 0),
            outside: Object.values(snap.links).reduce((a, l) => a + l.outsidePeople, 0),
            busRiders: busTotal,
            responders: Object.values(snap.lanes).reduce((a, l) => a + l.emergCount, 0),
          });
        }
        if (tick >= clipStart && tick < stopAt) {
          const sigs = {};
          for (const [jid, s] of Object.entries(snap.signals)) {
            sigs[jid] = [s.phase, s.age, applied[jid], s.legal];
          }
          clipDecisions.push({ t: tick, signals: sigs });
        }
      },
      onSecond: (sec, getVehicles) => {
        if (sec >= clipStart && sec <= stopAt) {
          const vehs = getVehicles();
          clipFrames.push({
            t: sec,
            vehicles: vehs.map((v) => {
              const cls =
                v.kind === "emerg"
                  ? 20
                  : v.kind === "bus"
                    ? v.people >= 54
                      ? 12
                      : v.people >= 42
                        ? 11
                        : 10
                    : v.id % 5;
              return [v.id, cls, v.x, v.y, v.angle, v.speedMps];
            }),
          });
        }
      },
    });

    this.snapshot = res.finalSnapshot;
    this.vehicles = res.finalVehicles;
    const currentReading = {
      tick: stopAt,
      halted: Object.values(this.snapshot.links).reduce((a, l) => a + l.halted, 0),
      outside: Object.values(this.snapshot.links).reduce((a, l) => a + l.outsidePeople, 0),
      busRiders: this.vehicles.filter((v) => v.kind === "bus").reduce((a, v) => a + v.people, 0),
      responders: this.vehicles.filter((v) => v.kind === "emerg").length,
    };
    if (this.windowIdx < WINDOWS.length) {
      history.push(currentReading);
      const lastSigs = {};
      for (const [jid, s] of Object.entries(this.snapshot.signals)) {
        lastSigs[jid] = [s.phase, s.age, s.phase, []];
      }
      const d = this.district;
      const incidents =
        this.disrupted && d.shock < stopAt && d.shock + d.duration >= clipStart
          ? d.targets.map(([target, scope]) => ({
              kind: d.incident,
              target,
              scope,
              startSec: Math.max(clipStart, d.shock + 1),
              endSec: Math.min(stopAt, d.shock + d.duration),
            }))
          : [];
      this.clip = {
        start: clipStart,
        end: stopAt,
        frames: clipFrames,
        decisions: [...clipDecisions, { t: stopAt, signals: lastSigs }],
        incidents,
      };
      this.done = false;
      this.resultMetrics = null;
    } else {
      this.done = true;
      this.resultMetrics = res.metrics;
      this.clip = null;
    }
    this.history = history;
  }

  _digest() {
    return createHash("sha256").update(JSON.stringify(this.commands)).digest("hex");
  }

  _response(includeGeometry = false) {
    const tick = this.done ? null : WINDOWS[this.windowIdx];
    const d = this.district;
    const activeIncidents =
      this.disrupted && tick !== null && tick >= d.shock && tick < d.shock + d.duration
        ? d.targets.map(([target, scope]) => ({ kind: d.incident, target, scope }))
        : [];
    const junctions = {};
    for (const [jid, s] of Object.entries(this.snapshot.signals)) {
      junctions[jid] = { phase: s.phase, ageSec: s.age };
    }
    const links = {};
    for (const [eid, lk] of Object.entries(this.snapshot.links)) {
      links[eid] = {
        speed30Mps: lk.speed30Mps,
        occupancy30: lk.occupancy30,
        heat: lk.heat,
        gateable: lk.gateable,
        outsidePeople: lk.outsidePeople,
        halted: lk.halted,
      };
    }

    const out = {
      done: this.done,
      window: Math.min(WINDOWS.length, this.windowIdx + 1),
      windows: WINDOWS.length,
      tick,
      clicksLeft: this.done ? 0 : this.clicksLeft,
      limits: { clicks: MAX_CLICKS, directions: MAX_DIRECTIONS, gates: MAX_GATES },
      directions: { ...this.directions },
      gates: [...this.gates].sort(),
      junctions,
      links,
      vehicles: this.vehicles,
      incidents: activeIncidents,
      revision: this.revision,
      campaign: {
        pair: this.pair,
        districts: this.districts.map((dist) => ({
          name: dist.name,
          pair: dist.pair,
          width: dist.width,
          height: dist.height,
        })),
        version: "3.2",
      },
      history: this.history,
    };

    if (this.done && this.resultMetrics) {
      const neutral = this.neutralMetrics(this.pair, this.disrupted);
      out.eventDigest = this._digest();
      out.events = this.commands;
      out.scoreSummary = this.resultMetrics;
      out.debrief = compareShift(this.resultMetrics, neutral);
      out.record = { disrupted: this.disrupted, eventDigest: out.eventDigest };
      if (this.pairCheck) out.pairCheck = this.pairCheck;
    } else {
      out.nextTick = this.windowIdx + 1 < WINDOWS.length ? WINDOWS[this.windowIdx + 1] : HORIZON;
    }

    if (includeGeometry) {
      out.geometry = {
        meta: d.meta,
        netPolylines: d.netPolylines,
        junctionPolygons: d.junctionPolygons,
      };
    }
    return out;
  }

  state() {
    return this._response(true);
  }

  action(cmd, revision) {
    if (revision && String(revision) !== String(this.revision)) {
      throw new Error("This view is out of date. Reload to resume the shift.");
    }
    if (this.done) throw new Error("Shift already completed.");
    const currentTick = WINDOWS[this.windowIdx];
    if (cmd.tick !== currentTick) throw new Error("Stale command for another checkpoint.");

    if (cmd.action === "ADVANCE") {
      this.commands.push({ tick: currentTick, action: "ADVANCE" });
      this.windowIdx += 1;
      this.clicksLeft = MAX_CLICKS;
      this.revision += 1;
      this._simulateToCurrentPause();
      return this._response(false);
    }

    if (this.clicksLeft <= 0) throw new Error("No edits left at this checkpoint. Press Advance.");
    const target = cmd.target;
    if (cmd.action === "FAVOR_EW" || cmd.action === "FAVOR_NS") {
      if (!this.model.junctions.includes(target)) throw new Error("Unknown junction.");
      const axis = cmd.action === "FAVOR_EW" ? "EW" : "NS";
      if (!(target in this.directions) && Object.keys(this.directions).length >= MAX_DIRECTIONS) {
        throw new Error(`At most ${MAX_DIRECTIONS} intersections can be favored at once.`);
      }
      if (this.directions[target] === axis) delete this.directions[target];
      else this.directions[target] = axis;
    } else if (cmd.action === "GATE") {
      if (!this.model.gateable.has(target)) throw new Error("This road cannot be gated.");
      if (this.gates.has(target)) this.gates.delete(target);
      else if (this.gates.size >= MAX_GATES) throw new Error(`At most ${MAX_GATES} roads can be gated at once.`);
      else this.gates.add(target);
    } else {
      throw new Error("Unsupported action.");
    }

    this.clicksLeft -= 1;
    this.commands.push({ tick: currentTick, action: cmd.action, target });
    this.revision += 1;
    return this._response(false);
  }

  reset(options = {}, revision) {
    if (revision && String(revision) !== String(this.revision)) {
      throw new Error("This view is out of date. Reload to resume.");
    }
    if (typeof options.pair === "number") {
      if (options.pair < 0 || options.pair >= this.districts.length) throw new Error("Unknown district.");
      this.pair = options.pair;
      this.disrupted = true;
      this.resetSession([]);
      return this._response(true);
    }
    if (typeof options.fromWindow === "number") {
      if (!Number.isInteger(options.fromWindow)) throw new Error("Invalid rewind checkpoint.");
      const idx = options.fromWindow - 1;
      if (!this.done || idx < 0 || idx >= WINDOWS.length) throw new Error("Finish the shift before rewinding.");
      const prefix = this.commands.filter((c) => c.tick < WINDOWS[idx]);
      this.resetSession(prefix);
      return this._response(true);
    }
    if (options.twin === true) {
      if (!this.done) throw new Error("Finish the shift before trying the alternate evening.");
      this.disrupted = !this.disrupted;
      this.resetSession([]);
      return this._response(true);
    }
    this.resetSession([]);
    return this._response(true);
  }

  cameraClip(revision) {
    if (revision && String(revision) !== String(this.revision)) {
      throw new Error("This view is out of date. Reload to resume.");
    }
    if (this.done || !this.clip) throw new Error("Street replay is available while paused.");
    return this.clip;
  }

  paired(revision) {
    if (revision && String(revision) !== String(this.revision)) {
      throw new Error("This view is out of date.");
    }
    if (!this.done || !this.resultMetrics) throw new Error("Finish the shift first.");
    if (!this.pairCheck) {
      const otherDisrupted = !this.disrupted;
      const otherCtrl = replayControls(this.model, this.commands, otherDisrupted);
      const otherPlay = runLocalSimulation(this.model, otherCtrl, { disrupted: otherDisrupted }).metrics;
      const curNeutral = this.neutralMetrics(this.pair, this.disrupted);
      const otherNeutral = this.neutralMetrics(this.pair, otherDisrupted);

      const mkBranch = (play, auto) => ({
        cost: Number(play.cost.toFixed(2)),
        automatic: Number(auto.cost.toFixed(2)),
        gainPct: Number((((auto.cost - play.cost) / auto.cost) * 100).toFixed(2)),
        unfinishedDelta: play.unfinished_people - auto.unfinished_people,
        busDelta: Number((play.bus_s - auto.bus_s).toFixed(1)),
        tailDelta: Number((play.tail_s - auto.tail_s).toFixed(1)),
      });
      const ord = this.disrupted ? mkBranch(otherPlay, otherNeutral) : mkBranch(this.resultMetrics, curNeutral);
      const disp = this.disrupted ? mkBranch(this.resultMetrics, curNeutral) : mkBranch(otherPlay, otherNeutral);
      const rOrd = ord.cost / ord.automatic;
      const rDisp = disp.cost / disp.automatic;
      const geomR = Math.sqrt(rOrd * rDisp);
      this.pairCheck = {
        branches: { ordinary: ord, disrupted: disp },
        geomR: Number(geomR.toFixed(4)),
        gainPct: Number(((1 - geomR) * 100).toFixed(2)),
        bothClear:
          ord.cost < ord.automatic &&
          disp.cost < disp.automatic &&
          ord.unfinishedDelta <= 0 &&
          disp.unfinishedDelta <= 0,
      };
    }
    return this.pairCheck;
  }

  replays(revision) {
    if (revision && String(revision) !== String(this.revision)) {
      throw new Error("This view is out of date.");
    }
    if (!this.done) throw new Error("Finish the shift before opening Replay Lab.");
    if (!this.recordings) {
      const playCtrl = replayControls(this.model, this.commands, this.disrupted);
      const autoCtrl = makeTmcController(this.model, () => ({ directions: {}, gates: new Set() }));
      const a = recordLocalTrpl(this.model, playCtrl, { disrupted: this.disrupted, label: "Your shift" });
      const b = recordLocalTrpl(this.model, autoCtrl, { disrupted: this.disrupted, label: "Automatic" });
      this.recordings = { shift: a.trpl, neutral: b.trpl };
    }
    return {
      shift: `/replays/${this.revision}/shift.trpl`,
      neutral: `/replays/${this.revision}/neutral.trpl`,
    };
  }

  getReplayBytes(pathname) {
    if (!this.recordings) return null;
    for (const [k, buf] of Object.entries(this.recordings)) {
      if (pathname === `/replays/${this.revision}/${k}.trpl`) return buf;
    }
    return null;
  }
}

function parsePort() {
  const args = process.argv.slice(2);
  let port = Number(process.env.PORT || "8765");
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === "-h" || args[i] === "--help") {
      console.log("Usage: node local-tmc.mjs [--port 8765]");
      process.exit(0);
    }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid port: ${port} (expected integer 0..65535)`);
    process.exit(1);
  }
  return port;
}

const here = resolve(fileURLToPath(new URL(".", import.meta.url)));
const dist = join(here, "dist");
if (!existsSync(join(dist, "index.html"))) {
  console.error("Viewer build missing. Run `npm --prefix viewer run build` first.");
  process.exit(1);
}

const port = parsePort();
const session = new LocalTmcSession();

const server = createServer((req, res) => {
  const host = (req.headers.host || "").split(":")[0];
  if (host && host !== "127.0.0.1" && host !== "localhost") {
    res.writeHead(403).end("Local console only");
    return;
  }
  let url;
  try {
    url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
  } catch {
    res.writeHead(400).end("Bad request");
    return;
  }
  const sendJson = (status, body) => {
    const buf = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(buf.length),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(buf);
  };

  if (req.method === "GET") {
    if (url.pathname === "/" && !url.search) {
      res.writeHead(302, { location: "/?mode=tmc" });
      res.end();
      return;
    }
    if (url.pathname === "/api/state") {
      sendJson(200, session.state());
      return;
    }
    if (url.pathname.startsWith("/replays/")) {
      const data = session.getReplayBytes(url.pathname);
      if (!data) {
        res.writeHead(404).end("Not found");
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(data.length),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(data);
      return;
    }
    const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const target = resolve(dist, rel);
    if (!target.startsWith(dist + sep) && target !== dist) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    if (!existsSync(target) || !statSync(target).isFile()) {
      res.writeHead(404).end("Not found");
      return;
    }
    const body = readFileSync(target);
    res.writeHead(200, {
      "content-type": MIME[extname(target)] || "application/octet-stream",
      "content-length": String(body.length),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(body);
    return;
  }

  if (req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        const msg = raw ? JSON.parse(raw) : {};
        const rev = req.headers["x-shift-revision"];
        if (url.pathname === "/api/action") sendJson(200, session.action(msg, rev));
        else if (url.pathname === "/api/reset") sendJson(200, session.reset(msg, rev));
        else if (url.pathname === "/api/camera") sendJson(200, session.cameraClip(rev));
        else if (url.pathname === "/api/paired") sendJson(200, session.paired(rev));
        else if (url.pathname === "/api/replay") sendJson(200, session.replays(rev));
        else res.writeHead(404).end("Not found");
      } catch (err) {
        sendJson(400, { error: err instanceof Error ? err.message : String(err) });
      }
    });
    return;
  }

  res.writeHead(405).end("Method not allowed");
});

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE" && !process.argv.includes("--port")) {
    server.listen(0, "127.0.0.1");
    return;
  }
  console.error(`Could not start on port ${port}: ${err instanceof Error ? err.message : err}`);
  console.error("Try another port: npm run play -- --port 8766");
  process.exit(1);
});

server.listen(port, "127.0.0.1", () => {
  const bound = server.address();
  const actualPort = typeof bound === "object" && bound ? bound.port : port;
  console.log(`\n  3D Traffic Control Room running at:`);
  console.log(`  http://127.0.0.1:${actualPort}/?mode=tmc\n`);
  console.log(`  Open the link above in your browser to play (Ctrl+C to stop).`);
});
