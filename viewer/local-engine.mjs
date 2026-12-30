/**
 * Self-contained deterministic microscopic city traffic engine (pure Node.js, zero SUMO).
 * Drives both the interactive 3D Traffic Control Room (`npm run play`) and the local
 * coding sandbox (`npm run sim`) using public practice district geometry.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync, deflateSync } from "node:zlib";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HORIZON = 1680;
export const TICK = 5;
export const MIN_GREEN = [15, 10, 15, 10];
export const MAX_GREEN = [45, 30, 45, 30];
export const YELLOW = 2;
export const ALL_RED = 3;
export const CLEARANCE = YELLOW + ALL_RED;
export const STARVATION_SEC = 150;
export const UNFINISHED_PENALTY = 480;
export const FREE_SPEED = 13.89;

const VEH_SPEC = {
  car: { maxSpeed: 13.89, len: 5.0, gap: 2.5, accel: 2.6, decel: 4.5 },
  bus: { maxSpeed: 12.5, len: 11.5, gap: 2.5, accel: 1.8, decel: 3.5 },
  emerg: { maxSpeed: 13.89, len: 6.5, gap: 2.0, accel: 3.2, decel: 5.0 },
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let _cachedDistricts = null;

export function loadPublicDistricts() {
  if (_cachedDistricts) return _cachedDistricts;
  const here = resolve(fileURLToPath(new URL(".", import.meta.url)));
  const raw = readFileSync(join(here, "public-districts.json.gz"));
  _cachedDistricts = JSON.parse(gunzipSync(raw).toString("utf8"));
  return _cachedDistricts;
}

/** Build directed topology & valid rush-hour routes purely from public district geometry. */
export function buildDistrictModel(district) {
  const { meta, netPolylines } = district;
  const junctions = Object.keys(meta.specs).sort();
  const edges = Object.keys(meta.lengths).sort();

  const edgeToJunction = {};
  const edgeFromJunction = {};
  const edgeDirIdx = {};
  const straightNext = {};
  for (const jid of junctions) {
    const spec = meta.specs[jid];
    for (let d = 0; d < 4; d++) {
      edgeToJunction[spec.in[d]] = jid;
      edgeDirIdx[spec.in[d]] = d;
      edgeFromJunction[spec.out[d]] = jid;
      straightNext[spec.in[d]] = spec.out[d];
    }
  }

  const entryEdges = edges.filter((e) => !(e in edgeFromJunction));
  const exitEdges = new Set(edges.filter((e) => !(e in edgeToJunction)));
  const gateable = new Set(edges.filter((e) => e in edgeFromJunction && e in edgeToJunction));

  // Precompute lane polyline endpoints and heading (CW from +Y_north in degrees)
  const laneGeom = {};
  for (const eid of edges) {
    const len = meta.lengths[eid];
    for (let lane = 0; lane < 3; lane++) {
      const lid = `${eid}_${lane}`;
      const poly = netPolylines[lid];
      const pts = poly ? poly.points : [[0, 0], [len, 0]];
      const [x0, y0] = pts[0];
      const [x1, y1] = pts[pts.length - 1];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const angle = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
      laneGeom[lid] = { eid, lane, length: poly ? poly.length : len, x0, y0, dx, dy, angle };
    }
  }

  // Movement lookup: (edge, turn) -> { jid, phase, toEdge, fromLanes, toLane, turn }
  const nextMove = {};
  const junctionMovements = {};
  for (const jid of junctions) {
    const spec = meta.specs[jid];
    const moves = [];
    for (let d = 0; d < 4; d++) {
      const fromEdge = spec.in[d];
      const thruPhase = d % 2 === 0 ? 0 : 2;
      const leftPhase = d % 2 === 0 ? 1 : 3;
      const straightEdge = spec.out[d];
      const rightEdge = spec.out[(d + 3) % 4];
      const leftEdge = spec.out[(d + 1) % 4];

      nextMove[`${fromEdge}:s`] = { jid, phase: thruPhase, toEdge: straightEdge, fromLanes: [0, 1], toLane: 1, turn: "straight" };
      nextMove[`${fromEdge}:r`] = { jid, phase: thruPhase, toEdge: rightEdge, fromLanes: [0], toLane: 0, turn: "right" };
      nextMove[`${fromEdge}:l`] = { jid, phase: leftPhase, toEdge: leftEdge, fromLanes: [2], toLane: 1, turn: "left" };

      moves.push(
        { fromEdge, fromLane: `${fromEdge}_0`, toEdge: straightEdge, toLane: `${straightEdge}_0`, phase: thruPhase, turn: "straight" },
        { fromEdge, fromLane: `${fromEdge}_0`, toEdge: rightEdge, toLane: `${rightEdge}_0`, phase: thruPhase, turn: "right" },
        { fromEdge, fromLane: `${fromEdge}_1`, toEdge: straightEdge, toLane: `${straightEdge}_1`, phase: thruPhase, turn: "straight" },
        { fromEdge, fromLane: `${fromEdge}_2`, toEdge: leftEdge, toLane: `${leftEdge}_1`, phase: leftPhase, turn: "left" },
      );
    }
    junctionMovements[jid] = moves;
  }

  // Build straight & turning routes from every entry edge
  const straightRoutes = [];
  const allRoutes = [];
  for (const start of entryEdges) {
    const path = [start];
    let cur = start;
    while (cur in edgeToJunction && path.length < 12) {
      const m = nextMove[`${cur}:s`];
      if (!m) break;
      path.push(m.toEdge);
      cur = m.toEdge;
    }
    const baseRoute = { id: start, edges: path, turns: path.slice(0, -1).map(() => "s") };
    straightRoutes.push(baseRoute);
    allRoutes.push(baseRoute);

    for (let step = 0; step < path.length - 1; step++) {
      for (const turn of ["l", "r"]) {
        const sub = path.slice(0, step + 1);
        const turns = Array(step).fill("s");
        const firstTurn = nextMove[`${path[step]}:${turn}`];
        if (!firstTurn) continue;
        turns.push(turn);
        let c = firstTurn.toEdge;
        sub.push(c);
        while (c in edgeToJunction && sub.length < 12) {
          const ms = nextMove[`${c}:s`];
          if (!ms) break;
          turns.push("s");
          c = ms.toEdge;
          sub.push(c);
        }
        allRoutes.push({ id: `${start}_${turn}${step + 1}`, edges: sub, turns });
      }
    }
  }

  // Pick main rush-hour wave corridor through the incident edge so disruptions genuinely matter
  const rng = mulberry32(0x51a71 + district.pair * 9973);
  const routesByEntry = {};
  for (const r of allRoutes) {
    const entry = r.edges[0];
    (routesByEntry[entry] ??= []).push(r);
  }
  const incidentEdgeSet = new Set(
    (district.targets || []).map(([t, scope]) => (scope === "edge" ? t : t.replace(/_\d+$/, ""))),
  );
  const corridors = straightRoutes.slice().sort((a, b) => b.edges.length - a.edges.length);
  const incidentCorridors = corridors.filter((r) => r.edges.some((e) => incidentEdgeSet.has(e)));
  const waveRoute = incidentCorridors[0] || corridors[0] || straightRoutes[0];
  const waveAxis = edgeDirIdx[waveRoute.edges[0]] % 2;
  const crossRoute =
    incidentCorridors.find((r) => edgeDirIdx[r.edges[0]] % 2 !== waveAxis) ||
    corridors.find((r) => edgeDirIdx[r.edges[0]] % 2 !== waveAxis) ||
    corridors[1] ||
    waveRoute;
  const oppRoute =
    corridors.find((r) => r !== waveRoute && r !== crossRoute && edgeDirIdx[r.edges[0]] % 2 === waveAxis) ||
    corridors.find((r) => r !== waveRoute && r !== crossRoute) ||
    waveRoute;

  const jobs = [];
  let nextId = 0;
  for (const entry of entryEdges) {
    const entryRoutes = routesByEntry[entry];
    const straight = entryRoutes[0];
    const lefts = entryRoutes.filter((r) => r.id.includes("_l"));
    const rights = entryRoutes.filter((r) => r.id.includes("_r"));
    const hitsIncident = straight.edges.some((e) => incidentEdgeSet.has(e));
    for (let sec = 0; sec < 1200; sec++) {
      let rate = 340;
      let leftP = 0.22;
      if (entry === waveRoute.edges[0] && sec >= 180 && sec < 920) {
        rate += 920;
        leftP = 0.16;
      } else if (entry === crossRoute.edges[0] && sec >= 360 && sec < 980) {
        rate += 460;
        leftP = 0.24;
      } else if (entry === oppRoute.edges[0] && sec >= 280 && sec < 840) {
        rate += 280;
      } else if (hitsIncident && sec >= 240 && sec < 880) {
        rate += 320;
      }
      if (rng() < rate / 3600) {
        const u = rng();
        let route = straight;
        if (u < leftP && lefts.length) route = lefts[Math.floor(rng() * lefts.length)];
        else if (u < leftP + 0.12 && rights.length) route = rights[Math.floor(rng() * rights.length)];
        jobs.push({ id: nextId++, depart: sec, route, kind: "car", weight: 1 });
      }
    }
  }

  // BRT buses (30/42/54 riders) every 60s on main & crossing corridors
  const busWeights = [30, 42, 54];
  for (let i = 0; i < 2; i++) {
    const route = i === 0 ? waveRoute : crossRoute;
    for (let sec = 25 + i * 24; sec < 1200; sec += 60) {
      jobs.push({
        id: nextId++,
        depart: sec,
        route,
        kind: "bus",
        weight: busWeights[Math.floor(rng() * busWeights.length)],
      });
    }
  }

  // 4 Emergency ambulances (weight 80) along main & crossing corridors
  const emergRoutes = [waveRoute, crossRoute, oppRoute, waveRoute];
  for (let i = 0; i < 4; i++) {
    jobs.push({ id: nextId++, depart: 220 + i * 215, route: emergRoutes[i], kind: "emerg", weight: 80 });
  }

  jobs.sort((a, b) => a.depart - b.depart || a.id - b.id);

  // Exact physics-derived free-flow lower bound C_free for Eval 3.2 scoring
  const freeTimes = [];
  let totalPeople = 0;
  let totalFree = 0;
  for (const job of jobs) {
    const sp = VEH_SPEC[job.kind];
    const dist =
      job.route.edges.reduce((acc, e) => acc + meta.lengths[e], 0) +
      10.0 * Math.max(0, job.route.edges.length - 1);
    const z = dist / sp.maxSpeed + sp.maxSpeed / (2 * sp.accel);
    freeTimes.push([z, job.weight]);
    totalPeople += job.weight;
    totalFree += z * job.weight;
  }
  freeTimes.sort((a, b) => b[0] - a[0]);
  let rem = totalPeople;
  let tailFree = 0;
  for (const [z, w] of freeTimes) {
    const take = Math.min(10 * w, rem);
    tailFree += z * take;
    rem -= take;
    if (!rem) break;
  }
  const freeFlowCost = (4 * totalFree + tailFree) / (5 * totalPeople);

  return {
    district,
    junctions,
    edges,
    entryEdges,
    exitEdges,
    gateable,
    edgeToJunction,
    edgeFromJunction,
    edgeDirIdx,
    straightNext,
    laneGeom,
    nextMove,
    junctionMovements,
    jobs,
    totalPeople,
    freeFlowCost,
  };
}

/** Deterministic 4-phase signal clock implementing the benchmark's legality rules. */
function permutations(arr) {
  if (arr.length <= 1) return [arr];
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const rest = arr.slice(0, i).concat(arr.slice(i + 1));
    for (const p of permutations(rest)) out.push([arr[i], ...p]);
  }
  return out;
}

class SignalClock {
  constructor() {
    this.phase = 0;
    this.age = 0;
    this.wait = [0, 0, 0, 0];
    this.clearing = 0;
    this.pendingPhase = 0;
  }

  _feasible(choice) {
    let first;
    if (choice === this.phase) {
      first = Math.max(TICK, MIN_GREEN[choice] - this.age) + TICK;
    } else {
      if (this.wait[choice] + TICK > STARVATION_SEC) return false;
      first = TICK + MIN_GREEN[choice] + TICK;
    }
    const waiting = [];
    for (let p = 0; p < 4; p++) {
      if (p !== choice && this.wait[p] > 0) waiting.push(p);
    }
    for (const order of permutations(waiting)) {
      let delay = first;
      let ok = true;
      for (const p of order) {
        if (this.wait[p] + delay > STARVATION_SEC) {
          ok = false;
          break;
        }
        delay += MIN_GREEN[p] + TICK;
      }
      if (ok) return true;
    }
    return false;
  }

  legalPhases() {
    let legal;
    if (this.age < MIN_GREEN[this.phase]) {
      legal = [this.phase];
    } else if (this.age >= MAX_GREEN[this.phase]) {
      legal = [0, 1, 2, 3].filter((p) => p !== this.phase);
    } else {
      legal = [0, 1, 2, 3];
    }
    const maxRed = Math.max(...this.wait);
    if (maxRed + MIN_GREEN[0] + MIN_GREEN[1] + MIN_GREEN[2] + MIN_GREEN[3] + 4 * TICK > STARVATION_SEC) {
      const filtered = legal.filter((p) => this._feasible(p));
      if (filtered.length > 0) legal = filtered;
    }
    return legal;
  }

  applyChoice(chosen) {
    const legal = this.legalPhases();
    let pick = chosen;
    if (!legal.includes(pick)) {
      pick = legal.includes(this.phase)
        ? this.phase
        : [1, 2, 3].map((d) => (this.phase + d) % 4).find((p) => legal.includes(p)) ?? legal[0];
    }
    if (pick !== this.phase) {
      this.clearing = CLEARANCE;
      this.pendingPhase = pick;
    }
    return pick;
  }

  stepSecond(phaseHasQueue) {
    if (this.clearing > 0) {
      for (let p = 0; p < 4; p++) {
        if (phaseHasQueue[p]) this.wait[p] += 1;
        else this.wait[p] = 0;
      }
      this.clearing -= 1;
      if (this.clearing === 0) {
        this.phase = this.pendingPhase;
        this.age = 0;
        this.wait[this.phase] = 0;
      }
      return;
    }
    this.age += 1;
    for (let p = 0; p < 4; p++) {
      if (p === this.phase) this.wait[p] = 0;
      else if (phaseHasQueue[p]) this.wait[p] += 1;
      else this.wait[p] = 0;
    }
  }
}

export function fixedController(snapshot) {
  const actions = {};
  for (const [jid, sig] of Object.entries(snapshot.signals)) {
    const nxt = (sig.phase + 1) % 4;
    if (sig.age >= (sig.phase % 2 ? 15 : 30) && sig.legal.includes(nxt)) actions[jid] = nxt;
    else if (sig.legal.includes(sig.phase)) actions[jid] = sig.phase;
    else {
      actions[jid] =
        [1, 2, 3].map((d) => (sig.phase + d) % 4).find((p) => sig.legal.includes(p)) ?? sig.legal[0];
    }
  }
  return actions;
}

/**
 * Operator-modulated TMC controller used by the playable 3D Traffic Control Room (`npm run play`).
 * - Automatic (no edits): simple vehicle-only queue policy (no bus/ambulance priority or gating).
 * - FAVOR_EW / FAVOR_NS: unlocks bus rider priority, ambulance preemption, and directional weighting.
 * - GATE: speed- and occupancy-aware metering on direct & 1-block-upstream feeders of a bottleneck.
 */
export function makeTmcController(model, getControls) {
  const { district, junctions, straightNext } = model;
  return (snapshot) => {
    const { directions, gates } = getControls();
    const ridersByLane = {};
    const etaByLane = {};
    for (const v of Object.values(snapshot.transit)) {
      if (v.kind === "bus") {
        ridersByLane[v.laneId] = (ridersByLane[v.laneId] || 0) + Math.max(0, v.people - 1);
      } else if (v.kind === "emerg") {
        const eid = v.laneId.replace(/_\d+$/, "");
        const dist = Math.max(0, (district.meta.lengths[eid] || 120) - v.pos);
        const spd = Math.max(2.5, snapshot.lanes[v.laneId]?.meanSpeed ?? 2.5);
        const sec = dist / spd;
        if (!(v.laneId in etaByLane) || sec < etaByLane[v.laneId]) etaByLane[v.laneId] = sec;
      }
    }

    const meter = (output) => {
      const lk = snapshot.links[output];
      const spd = lk ? lk.speed30Mps : FREE_SPEED;
      const occ = lk ? lk.occupancy30 : 0;
      const slow = Math.max(0, 1 - spd / 6.5);
      if (gates.has(output)) {
        const stress = Math.min(1, occ + 0.45 * slow + 0.45);
        return Math.max(0.05, 1 - 0.95 * stress * stress);
      }
      const nxt = straightNext[output];
      if (nxt && gates.has(nxt)) {
        const nlk = snapshot.links[nxt];
        const nSpd = nlk ? nlk.speed30Mps : FREE_SPEED;
        const nOcc = nlk ? nlk.occupancy30 : 0;
        const nSlow = Math.max(0, 1 - nSpd / 6.5);
        const stress = Math.min(1, 0.5 * occ + 0.5 * nOcc + 0.35 * nSlow + 0.225);
        return Math.max(0.18, 1 - 0.8 * stress * stress);
      }
      return 1.0;
    };

    const actions = {};
    for (const jid of junctions) {
      const sig = snapshot.signals[jid];
      const legal = sig.legal;
      if (legal.length === 1) {
        actions[jid] = legal[0];
        continue;
      }
      const spec = district.meta.specs[jid];
      const bias = directions[jid]; // "EW" | "NS" | undefined
      const scores = [0, 0, 0, 0];
      const urgent = [];
      let currentCount = 0;

      for (const p of legal) {
        const axis = Math.floor(p / 2);
        const left = p % 2;
        const axisName = axis === 0 ? "EW" : "NS";
        for (const dir of [axis, axis + 2]) {
          const approach = spec.in[dir];
          const output = spec.out[(dir + left) % 4];
          let demand = 0;
          let extra = 0;
          const indices = left ? [2] : [0, 1];
          for (const idx of indices) {
            const lid = `${approach}_${idx}`;
            const ln = snapshot.lanes[lid];
            demand += ln.halted + 0.65 * (ln.vehicles - ln.halted);
            if (p === sig.phase) currentCount += ln.vehicles;
            if (bias === axisName) {
              extra += ridersByLane[lid] || 0;
              if (lid in etaByLane && etaByLane[lid] <= 15) {
                urgent.push([etaByLane[lid], p]);
              }
            }
          }
          if (bias) {
            if (bias === axisName) demand = 1.35 * demand + 0.85 * extra;
            else demand *= 0.65;
          }
          scores[p] += demand * meter(output);
        }
      }

      const alts = legal.filter((p) => p !== sig.phase);
      let best = alts[0] ?? sig.phase;
      for (const p of alts) {
        if (
          scores[p] > scores[best] ||
          (scores[p] === scores[best] && ((p - sig.phase + 4) % 4) < ((best - sig.phase + 4) % 4))
        ) {
          best = p;
        }
      }
      const favored = bias !== undefined && bias === (sig.phase < 2 ? "EW" : "NS");
      const margin = 4.6 + (favored && currentCount > 0 ? 1.8 : 0) - 0.14 * (sig.age - MIN_GREEN[sig.phase]);
      if (urgent.length > 0) {
        urgent.sort((a, b) => a[0] - b[0]);
        actions[jid] = urgent[0][1];
      } else if (
        !legal.includes(sig.phase) ||
        (currentCount === 0 && scores[best] > 0.5) ||
        scores[best] > scores[sig.phase] + margin
      ) {
        actions[jid] = best;
      } else {
        actions[jid] = sig.phase;
      }
    }
    return actions;
  };
}

/** Shared single-source-of-truth simulation state used by both sync and async runners. */
function createSimEngine(model, disrupted) {
  const { district, junctions, edges, edgeToJunction, laneGeom, jobs } = model;
  const clocks = {};
  for (const jid of junctions) clocks[jid] = new SignalClock();

  const laneVehs = {};
  for (const eid of edges) {
    for (let l = 0; l < 3; l++) laneVehs[`${eid}_${l}`] = [];
  }
  const pendingByEdge = {};
  for (const e of model.entryEdges) pendingByEdge[e] = [];
  const edgeHist = {};
  for (const e of edges) edgeHist[e] = [];

  const arrived = new Map();
  const active = new Map();
  let jobIdx = 0;

  function incidentSpeedCap(eid, lane, sec) {
    if (!disrupted || sec < district.shock || sec >= district.shock + district.duration) {
      return FREE_SPEED;
    }
    const ramp = Math.min(1, (sec - district.shock + 1) / 10);
    let cap = FREE_SPEED;
    for (const [target, scope, targetCap] of district.targets) {
      if (scope === "edge" && target === eid) {
        cap = Math.min(cap, FREE_SPEED + (targetCap - FREE_SPEED) * ramp);
      } else if (scope === "lane") {
        if (target === `${eid}_${lane}`) {
          cap = Math.min(cap, FREE_SPEED + (targetCap - FREE_SPEED) * ramp);
        } else if (lane === 1 && target === `${eid}_0`) {
          // Two-into-one merge bottleneck around a stalled truck in lane 0
          const mergeCap = Math.min(FREE_SPEED, Math.max(targetCap * 1.4, 3.2));
          cap = Math.min(cap, FREE_SPEED + (mergeCap - FREE_SPEED) * ramp);
        }
      }
    }
    return cap;
  }

  function laneCanInsert(lid, gap = 2.5, insertPos = 0.5) {
    const arr = laneVehs[lid];
    if (arr.length === 0) return true;
    const lead = arr[0];
    return lead.pos - VEH_SPEC[lead.kind].len >= insertPos + gap;
  }

  function pickLane(edge, turn, sec, gap = 2.5, insertPos = 0.5, reserved = null) {
    if (turn === "l") return `${edge}_2`;
    if (turn === "r") return `${edge}_0`;
    const l0 = `${edge}_0`;
    const l1 = `${edge}_1`;
    const ok0 = (!reserved || !reserved.has(l0)) && laneCanInsert(l0, gap, insertPos);
    const ok1 = (!reserved || !reserved.has(l1)) && laneCanInsert(l1, gap, insertPos);
    if (ok1 && !ok0) return l1;
    if (ok0 && !ok1) return l0;
    if (incidentSpeedCap(edge, 0, sec) < FREE_SPEED * 0.7 && ok1) {
      if (laneVehs[l1].length <= laneVehs[l0].length + 2) return l1;
    }
    return laneVehs[l1].length <= laneVehs[l0].length ? l1 : l0;
  }

  function buildSnapshot(tick) {
    const lanes = {};
    const transit = {};
    for (const eid of edges) {
      const cap = Math.max(1, district.meta.lengths[eid] / 7.5);
      for (let l = 0; l < 3; l++) {
        const lid = `${eid}_${l}`;
        const arr = laneVehs[lid];
        let halted = 0;
        let speedSum = 0;
        let busRiders = 0;
        let emergCount = 0;
        for (const v of arr) {
          if (v.speed < 0.8) halted++;
          speedSum += v.speed;
          if (v.kind === "bus") {
            busRiders += Math.max(0, v.weight - 1);
            transit[v.id] = { id: v.id, kind: "bus", laneId: lid, pos: v.pos, people: v.weight };
          } else if (v.kind === "emerg") {
            emergCount++;
            transit[v.id] = { id: v.id, kind: "emerg", laneId: lid, pos: v.pos, people: v.weight };
          }
        }
        lanes[lid] = {
          vehicles: arr.length,
          halted,
          meanSpeed: arr.length ? speedSum / arr.length : FREE_SPEED,
          occupancy: Math.min(1, arr.length / cap),
          busRiders,
          emergCount,
        };
      }
    }
    const outside = {};
    for (const e of model.entryEdges) {
      let sum = 0;
      for (const v of pendingByEdge[e]) sum += v.weight;
      outside[e] = sum;
    }
    const signals = {};
    for (const jid of junctions) {
      const clk = clocks[jid];
      signals[jid] = {
        phase: clk.phase,
        age: clk.clearing > 0 ? -clk.clearing : clk.age,
        legal: clk.legalPhases(),
      };
    }
    const links = {};
    for (const eid of edges) {
      const l0 = lanes[`${eid}_0`];
      const l1 = lanes[`${eid}_1`];
      const l2 = lanes[`${eid}_2`];
      const spd = (l0.meanSpeed + l1.meanSpeed) / 2;
      const occ = Math.min(1, (l0.occupancy + l1.occupancy) / 2);
      const hist = edgeHist[eid];
      hist.push([spd, occ]);
      if (hist.length > 6) hist.shift();
      const s30 = hist.reduce((a, b) => a + b[0], 0) / hist.length;
      const o30 = hist.reduce((a, b) => a + b[1], 0) / hist.length;
      const heat = s30 < 3.5 && o30 > 0.42 ? "red" : s30 < 6.5 && o30 > 0.25 ? "amber" : "clear";
      links[eid] = {
        speed30Mps: Number(s30.toFixed(2)),
        occupancy30: Number(o30.toFixed(3)),
        heat,
        gateable: model.gateable.has(eid),
        outsidePeople: outside[eid] || 0,
        halted: l0.halted + l1.halted + l2.halted,
        vehicles: l0.vehicles + l1.vehicles + l2.vehicles,
      };
    }
    return { tick, lanes, outside, transit, signals, links };
  }

  function snapshotVehicles() {
    const out = [];
    for (const v of active.values()) {
      const g = laneGeom[v.lid];
      const frac = Math.max(0, Math.min(1, v.pos / Math.max(1, g.length)));
      out.push({
        id: v.id,
        x: Number((g.x0 + g.dx * frac).toFixed(2)),
        y: Number((g.y0 + g.dy * frac).toFixed(2)),
        angle: Number(g.angle.toFixed(2)),
        speedMps: Number(v.speed.toFixed(2)),
        laneId: v.lid,
        kind: v.kind,
        people: v.weight,
      });
    }
    return out;
  }

  function applyChoices(choices) {
    const applied = {};
    for (const jid of junctions) {
      applied[jid] = clocks[jid].applyChoice(choices[jid]);
    }
    return applied;
  }

  function stepOneSecond(sec) {
    while (jobIdx < jobs.length && jobs[jobIdx].depart === sec) {
      const job = jobs[jobIdx++];
      pendingByEdge[job.route.edges[0]].push({
        ...job,
        stepIdx: 0,
        lid: "",
        pos: 0,
        speed: 0,
        wait: 0,
        timeLoss: 0,
      });
    }

    for (const entry of model.entryEdges) {
      const pq = pendingByEdge[entry];
      while (pq.length > 0) {
        const v = pq[0];
        const sp = VEH_SPEC[v.kind];
        const lid = pickLane(entry, v.route.turns[0] || "s", sec, sp.gap, 1.0);
        if (!laneCanInsert(lid, sp.gap, 1.0)) break;
        pq.shift();
        v.lid = lid;
        v.pos = 1.0;
        v.speed = Math.min(sp.maxSpeed, sp.accel);
        laneVehs[lid].unshift(v);
        active.set(v.id, v);
      }
      for (const v of pq) {
        v.wait += 1;
        v.timeLoss += 1;
      }
    }

    const transfers = [];
    const reservedTransfer = new Set();
    for (const eid of edges) {
      const jid = edgeToJunction[eid];
      const clk = jid ? clocks[jid] : null;
      const dIdx = model.edgeDirIdx[eid];

      for (let lane = 0; lane < 3; lane++) {
        const lid = `${eid}_${lane}`;
        const arr = laneVehs[lid];
        if (arr.length === 0) continue;
        const g = laneGeom[lid];
        const laneCap = incidentSpeedCap(eid, lane, sec);
        const reqPhase = dIdx % 2 === 0 ? (lane < 2 ? 0 : 1) : lane < 2 ? 2 : 3;
        const isGreen = !jid || (clk.clearing === 0 && clk.phase === reqPhase);

        for (let i = arr.length - 1; i >= 0; i--) {
          const v = arr[i];
          const sp = VEH_SPEC[v.kind];
          const maxSpd = Math.min(sp.maxSpeed, laneCap);
          let targetSpd = Math.min(maxSpd, v.speed + sp.accel);

          if (i < arr.length - 1) {
            const lead = arr[i + 1];
            const gap = lead.pos - VEH_SPEC[lead.kind].len - v.pos - sp.gap;
            targetSpd = gap <= 0 ? 0 : Math.min(targetSpd, Math.max(0, gap));
          } else if (jid && !isGreen) {
            const distToStop = g.length - 1.5 - v.pos;
            targetSpd = distToStop <= 0.5 ? 0 : Math.min(targetSpd, Math.max(0, distToStop));
          }

          v.speed = Math.max(0, Math.min(maxSpd, targetSpd));
          if (v.speed < 0.8) v.wait += 1;
          if (v.speed < sp.maxSpeed) v.timeLoss += 1 - v.speed / sp.maxSpeed;
          v.pos += v.speed;

          if (v.pos >= g.length) {
            if (!jid || v.stepIdx >= v.route.edges.length - 1) {
              arr.splice(i, 1);
              active.delete(v.id);
              arrived.set(v.id, {
                depart: v.depart,
                arrival: sec + 1,
                weight: v.weight,
                kind: v.kind,
                origin: v.route.edges[0],
                timeLoss: v.timeLoss,
                wait: v.wait,
              });
            } else if (isGreen) {
              const nextEdge = v.route.edges[v.stepIdx + 1];
              const nextLid = pickLane(nextEdge, v.route.turns[v.stepIdx + 1] || "s", sec, sp.gap, 0.5, reservedTransfer);
              if (!reservedTransfer.has(nextLid) && laneCanInsert(nextLid, sp.gap, 0.5)) {
                reservedTransfer.add(nextLid);
                arr.splice(i, 1);
                transfers.push({ v, nextLid, overflow: Math.min(8, v.pos - g.length) });
              } else {
                v.pos = g.length - 0.5;
                v.speed = 0;
              }
            } else {
              v.pos = g.length - 0.5;
              v.speed = 0;
            }
          }
        }
      }
    }

    for (const { v, nextLid, overflow } of transfers) {
      v.stepIdx += 1;
      v.lid = nextLid;
      const destArr = laneVehs[nextLid];
      const maxPos =
        destArr.length > 0
          ? Math.max(0.5, destArr[0].pos - VEH_SPEC[destArr[0].kind].len - VEH_SPEC[v.kind].gap)
          : overflow;
      v.pos = Math.max(0.5, Math.min(overflow, maxPos));
      destArr.unshift(v);
    }

    for (const jid of junctions) {
      const spec = district.meta.specs[jid];
      const q = [false, false, false, false];
      for (let d = 0; d < 4; d++) {
        const e = spec.in[d];
        const tp = d % 2 === 0 ? 0 : 2;
        const lp = d % 2 === 0 ? 1 : 3;
        if (
          laneVehs[`${e}_0`].some((v) => v.speed < 0.8) ||
          laneVehs[`${e}_1`].some((v) => v.speed < 0.8)
        ) {
          q[tp] = true;
        }
        if (laneVehs[`${e}_2`].some((v) => v.speed < 0.8)) q[lp] = true;
      }
      clocks[jid].stepSecond(q);
    }
  }

  function computeMetrics() {
    const times = [];
    let totalPeople = 0;
    let totalZ = 0;
    let unfinishedPeople = 0;
    const classZ = { car: 0, bus: 0, emerg: 0 };
    const classP = { car: 0, bus: 0, emerg: 0 };
    const carWaits = [];
    for (const job of jobs) {
      const rec = arrived.get(job.id);
      let z;
      let wait;
      if (rec) {
        z = rec.arrival - job.depart;
        wait = rec.wait;
      } else {
        unfinishedPeople += job.weight;
        z = HORIZON - job.depart + UNFINISHED_PENALTY;
        wait = HORIZON - job.depart;
      }
      times.push([z, job.weight]);
      totalPeople += job.weight;
      totalZ += z * job.weight;
      classZ[job.kind] += z * job.weight;
      classP[job.kind] += job.weight;
      if (job.kind === "car") carWaits.push(wait);
    }
    times.sort((a, b) => b[0] - a[0]);
    let rem = totalPeople;
    let tail = 0;
    for (const [z, w] of times) {
      const take = Math.min(10 * w, rem);
      tail += z * take;
      rem -= take;
      if (!rem) break;
    }
    carWaits.sort((a, b) => a - b);
    const p99 = carWaits.length ? carWaits[Math.max(0, Math.ceil(carWaits.length * 0.99) - 1)] : 0;
    return {
      cost: (4 * totalZ + tail) / (5 * totalPeople),
      mean_s: totalZ / totalPeople,
      tail_s: tail / totalPeople,
      car_s: classZ.car / Math.max(1, classP.car),
      bus_s: classZ.bus / Math.max(1, classP.bus),
      emerg_s: classZ.emerg / Math.max(1, classP.emerg),
      p99_car_wait_s: p99,
      people: totalPeople,
      vehicles: jobs.length,
      unfinished_people: unfinishedPeople,
      unfinished_vehicles: jobs.length - arrived.size,
      free_flow_cost_s: model.freeFlowCost,
    };
  }

  return { buildSnapshot, snapshotVehicles, applyChoices, stepOneSecond, computeMetrics };
}

function makeDiagFrame(district, tick, snap, applied, haltedHist) {
  const signals = {};
  for (const [jid, sig] of Object.entries(snap.signals)) {
    signals[jid] = [sig.phase, sig.age, applied[jid], sig.legal];
  }
  const emergEtaByEdge = {};
  for (const v of Object.values(snap.transit)) {
    if (v.kind !== "emerg") continue;
    const eid = v.laneId.replace(/_\d+$/, "");
    const len = district.meta.lengths[eid] || 120;
    const spd = Math.max(2.5, snap.lanes[v.laneId]?.meanSpeed ?? 2.5);
    const eta = Math.max(0, len - v.pos) / spd;
    if (!(eid in emergEtaByEdge) || eta < emergEtaByEdge[eid]) emergEtaByEdge[eid] = eta;
  }
  const links = {};
  const approaches = {};
  const outside = {};
  for (const [eid, lk] of Object.entries(snap.links)) {
    const heatCode = lk.heat === "red" ? 2 : lk.heat === "amber" ? 1 : 0;
    if (lk.outsidePeople) outside[eid] = lk.outsidePeople;
    links[eid] = [lk.speed30Mps, lk.occupancy30, heatCode, lk.vehicles, lk.halted, lk.outsidePeople];
    const l0 = snap.lanes[`${eid}_0`];
    const l1 = snap.lanes[`${eid}_1`];
    const l2 = snap.lanes[`${eid}_2`];
    const busR = l0.busRiders + l1.busRiders + l2.busRiders;
    const emergC = l0.emergCount + l1.emergCount + l2.emergCount;
    const m3tt = Number((district.meta.lengths[eid] / Math.max(2.5, lk.speed30Mps)).toFixed(1));
    const hist = (haltedHist[eid] ??= []);
    const qVel = hist.length ? Number(((lk.halted - hist[0]) / 15).toFixed(3)) : 0.0;
    hist.push(lk.halted);
    if (hist.length > 3) hist.shift();
    approaches[eid] = [
      1.0,
      qVel,
      busR,
      emergC,
      eid in emergEtaByEdge ? Number(emergEtaByEdge[eid].toFixed(1)) : null,
      Number(l2.occupancy.toFixed(3)),
      m3tt,
      0,
    ];
  }
  return { t: tick, signals, links, approaches, outside };
}

function packPoseChunk(second, vehicles) {
  const buf = Buffer.allocUnsafe(4 + vehicles.length * 11);
  buf.writeUInt16LE(second, 0);
  buf.writeUInt16LE(vehicles.length, 2);
  let off = 4;
  for (const v of vehicles) {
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
    buf.writeUInt16LE(v.id & 0xffff, off);
    buf.writeUInt8(cls, off + 2);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v.x * 10))), off + 3);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v.y * 10))), off + 5);
    buf.writeUInt16LE(Math.round((((v.angle % 360) + 360) % 360) * 100) % 36000, off + 7);
    buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(v.speedMps * 100))), off + 9);
    off += 11;
  }
  return buf;
}

function packTrpl(district, disrupted, label, metrics, poseChunks, diagFrames) {
  const incidents = disrupted
    ? district.targets.map(([target, scope, capSpeed]) => ({
        kind: district.incident,
        target,
        scope,
        capSpeed,
        startSec: district.shock,
        endSec: district.shock + district.duration,
      }))
    : [];
  const header = {
    schemaVersion: "3.0",
    evalVersion: "3.2",
    district: createHash("sha256").update(JSON.stringify(district.meta)).digest("hex"),
    diagnostics: "observed/1",
    label,
    disrupted: Boolean(disrupted),
    meta: district.meta,
    netPolylines: district.netPolylines,
    junctionPolygons: district.junctionPolygons,
    connections: [],
    incidentEvents: incidents,
    scoreSummary: metrics,
  };
  const hBuf = deflateSync(Buffer.from(JSON.stringify(header), "utf8"));
  const pBuf = deflateSync(Buffer.concat(poseChunks));
  const dBuf = deflateSync(Buffer.from(JSON.stringify(diagFrames), "utf8"));
  const dir = Buffer.allocUnsafe(18);
  Buffer.from("TRPL\x02\x00", "latin1").copy(dir, 0);
  dir.writeUInt32LE(hBuf.length, 6);
  dir.writeUInt32LE(pBuf.length, 10);
  dir.writeUInt32LE(dBuf.length, 14);
  return Buffer.concat([dir, hBuf, pBuf, dBuf]);
}

/** Synchronous simulation for the playable 3D Traffic Control Room (`npm run play`). */
export function runLocalSimulation(
  model,
  controller,
  { disrupted = false, onSecond = null, onTick = null, stopAtSecond = HORIZON } = {},
) {
  const sim = createSimEngine(model, disrupted);
  for (let tick = 0; tick < stopAtSecond; tick += TICK) {
    const snap = sim.buildSnapshot(tick);
    const applied = sim.applyChoices(controller(snap));
    if (onTick) onTick(tick, snap, applied);
    for (let off = 0; off < TICK; off++) {
      const sec = tick + off;
      if (sec >= stopAtSecond) break;
      sim.stepOneSecond(sec);
      if (onSecond) onSecond(sec + 1, sim.snapshotVehicles);
    }
  }
  return {
    metrics: sim.computeMetrics(),
    finalSnapshot: sim.buildSnapshot(stopAtSecond),
    finalVehicles: sim.snapshotVehicles(),
  };
}

/** Encode a synchronous run directly into a valid TRPL v2 binary replay container. */
export function recordLocalTrpl(model, controller, { disrupted = false, label = "Local run" } = {}) {
  const poseChunks = [];
  const diagFrames = [];
  const haltedHist = {};
  const res = runLocalSimulation(model, controller, {
    disrupted,
    onTick(tick, snap, applied) {
      diagFrames.push(makeDiagFrame(model.district, tick, snap, applied, haltedHist));
    },
    onSecond(second, getVehicles) {
      poseChunks.push(packPoseChunk(second, getVehicles()));
    },
  });
  return {
    trpl: packTrpl(model.district, disrupted, label, res.metrics, poseChunks, diagFrames),
    metrics: res.metrics,
  };
}

/** Async simulation for external NDJSON candidate runners (`npm run sim`). */
export async function runLocalSimulationAsync(
  model,
  asyncController,
  { disrupted = false, recordTrpl = false, label = "Your controller" } = {},
) {
  const sim = createSimEngine(model, disrupted);
  const poseChunks = [];
  const diagFrames = [];
  const haltedHist = {};
  for (let tick = 0; tick < HORIZON; tick += TICK) {
    const snap = sim.buildSnapshot(tick);
    const applied = sim.applyChoices(await asyncController(snap));
    if (recordTrpl) diagFrames.push(makeDiagFrame(model.district, tick, snap, applied, haltedHist));
    for (let off = 0; off < TICK; off++) {
      const sec = tick + off;
      sim.stepOneSecond(sec);
      if (recordTrpl) poseChunks.push(packPoseChunk(sec + 1, sim.snapshotVehicles()));
    }
  }
  const metrics = sim.computeMetrics();
  const trpl = recordTrpl
    ? packTrpl(model.district, disrupted, label, metrics, poseChunks, diagFrames)
    : null;
  return { metrics, trpl };
}
