// Bundled as the trusted launcher's prefix. This practice bridge is not a sandbox.
async function run(load) {
  const { stdin, stdout, stderr } = process;
  const write = stdout.write.bind(stdout);
  const { parse, stringify } = JSON;
  const clone = structuredClone;
  const { freeze, isFrozen, values, keys, hasOwn } = Object;
  const math = Object.getOwnPropertyDescriptors(Math);
  delete math.random;
  const makeSafeError = (Base, name) => {
    function SafeError(message) {
      const err = Object.create(proto);
      err.name = name;
      err.message = message === undefined ? "" : String(message);
      return err;
    }
    const proto = freeze(Object.create(Base.prototype, {
      constructor: { value: SafeError, writable: false, enumerable: false, configurable: false },
    }));
    Object.defineProperty(SafeError, "prototype", { value: proto, writable: false, enumerable: false, configurable: false });
    Object.defineProperty(SafeError, Symbol.hasInstance, { value: x => x instanceof Base, writable: false, enumerable: false, configurable: false });
    return freeze(SafeError);
  };
  const safeError = makeSafeError(Error, "Error");
  const safeTypeError = makeSafeError(TypeError, "TypeError");
  const safeRangeError = makeSafeError(RangeError, "RangeError");

  function immutable(value) {
    if (value !== null && typeof value === "object" && !isFrozen(value)) {
      freeze(value);
      for (const child of values(value)) immutable(child);
    }
    return value;
  }

  function finite(v) {
    requireValid(typeof v === "number" && Number.isFinite(v));
    return v;
  }

  function exactKeys(obj, expected) {
    requireValid(obj && typeof obj === "object" && !Array.isArray(obj));
    const ks = keys(obj);
    requireValid(ks.length === expected.length);
    for (const k of expected) requireValid(hasOwn(obj, k));
  }

  function makeProjector(topology) {
    const laneSet = new Set();
    const edgeSet = new Set();
    const entrySet = new Set();
    const juncSet = new Set();
    for (const e of topology.edges) {
      edgeSet.add(e.edgeId);
      if (e.isEntry) entrySet.add(e.edgeId);
      for (const lid of e.lanes) laneSet.add(lid);
    }
    for (const j of topology.junctions) juncSet.add(j.junctionId);
    const sortedLanes = [...laneSet].sort();
    const sortedEdges = [...edgeSet].sort();
    const sortedEntries = [...entrySet].sort();
    const sortedJuncs = [...juncSet].sort();

    const M1_KEYS = ["vehicles", "halted", "rawSpeedMps", "ewmaSpeedMps", "occupancy", "queueVelocity15s", "staleTicks", "confidence"];
    const M2_KEYS = ["extraBusPassengers", "busCount", "emergencyCount", "minEmergencyEtaSec"];
    const M3_KEYS = [
      "edgeLanes", "edgeLengthM", "isEntryEdge", "isExitEdge", "laneLengthM", "laneCapacityVeh",
      "edgeCapacityPerLane", "isPinchEdge", "downstream1Hop", "nextStraightEdge", "corridors", "freeFlowTravelSec",
    ];
    const M4_KEYS = ["junctionId", "phase", "ageSec", "legalPhases", "remainingMaxGreenSec", "nextSwitchableTick"];

    return function snapshot(value, kind) {
      // Scrub V8's static RegExp.$1..$9 isolate slot between every module handoff.
      /(?:)/.exec("");
      if (kind === "m1") {
        exactKeys(value, ["tick", "lanes", "outsidePeopleByEdge"]);
        const lanes = {};
        requireValid(value.lanes && typeof value.lanes === "object" && !Array.isArray(value.lanes));
        requireValid(keys(value.lanes).length === sortedLanes.length);
        for (const lid of sortedLanes) {
          requireValid(hasOwn(value.lanes, lid));
          const row = value.lanes[lid];
          exactKeys(row, M1_KEYS);
          const clean = {};
          for (const k of M1_KEYS) clean[k] = finite(row[k]);
          lanes[lid] = clean;
        }
        const outside = {};
        requireValid(value.outsidePeopleByEdge && typeof value.outsidePeopleByEdge === "object" && !Array.isArray(value.outsidePeopleByEdge));
        requireValid(keys(value.outsidePeopleByEdge).length === sortedEntries.length);
        for (const eid of sortedEntries) {
          requireValid(hasOwn(value.outsidePeopleByEdge, eid));
          outside[eid] = finite(value.outsidePeopleByEdge[eid]);
        }
        requireValid(value.tick === tick);
        return immutable({ tick: finite(value.tick), lanes, outsidePeopleByEdge: outside });
      }
      if (kind === "m2") {
        exactKeys(value, ["tick", "byLane"]);
        const byLane = {};
        requireValid(value.byLane && typeof value.byLane === "object" && !Array.isArray(value.byLane));
        requireValid(keys(value.byLane).length === sortedLanes.length);
        for (const lid of sortedLanes) {
          requireValid(hasOwn(value.byLane, lid));
          const row = value.byLane[lid];
          exactKeys(row, M2_KEYS);
          const eta = row.minEmergencyEtaSec;
          requireValid(eta === null || (typeof eta === "number" && Number.isFinite(eta)));
          byLane[lid] = {
            extraBusPassengers: finite(row.extraBusPassengers),
            busCount: finite(row.busCount),
            emergencyCount: finite(row.emergencyCount),
            minEmergencyEtaSec: eta,
          };
        }
        requireValid(value.tick === tick);
        return immutable({ tick: finite(value.tick), byLane });
      }
      if (kind === "m3") {
        exactKeys(value, M3_KEYS);
        const recNum = (src, allow) => {
          requireValid(src && typeof src === "object" && !Array.isArray(src));
          const out = {};
          for (const k of keys(src).sort()) { requireValid(allow.has(k)); out[k] = finite(src[k]); }
          return out;
        };
        const recBool = (src, allow) => {
          requireValid(src && typeof src === "object" && !Array.isArray(src));
          const out = {};
          for (const k of keys(src).sort()) { requireValid(allow.has(k) && typeof src[k] === "boolean"); out[k] = src[k]; }
          return out;
        };
        const edgeLanes = {};
        requireValid(value.edgeLanes && typeof value.edgeLanes === "object" && !Array.isArray(value.edgeLanes));
        for (const k of keys(value.edgeLanes).sort()) {
          requireValid(edgeSet.has(k) && Array.isArray(value.edgeLanes[k]) && value.edgeLanes[k].length === 3);
          edgeLanes[k] = value.edgeLanes[k].map(l => { requireValid(laneSet.has(l)); return l; });
        }
        const downstream1Hop = {};
        requireValid(value.downstream1Hop && typeof value.downstream1Hop === "object" && !Array.isArray(value.downstream1Hop));
        for (const k of keys(value.downstream1Hop).sort()) {
          requireValid(laneSet.has(k) && Array.isArray(value.downstream1Hop[k]));
          downstream1Hop[k] = value.downstream1Hop[k].map(e => { requireValid(edgeSet.has(e)); return e; });
        }
        const nextStraightEdge = {};
        requireValid(value.nextStraightEdge && typeof value.nextStraightEdge === "object" && !Array.isArray(value.nextStraightEdge));
        for (const k of keys(value.nextStraightEdge).sort()) {
          const v = value.nextStraightEdge[k];
          requireValid(edgeSet.has(k) && (v === null || edgeSet.has(v)));
          nextStraightEdge[k] = v;
        }
        requireValid(Array.isArray(value.corridors));
        const corridors = value.corridors.map(chain => {
          requireValid(Array.isArray(chain));
          return chain.map(e => { requireValid(edgeSet.has(e)); return e; });
        });
        return immutable({
          edgeLanes,
          edgeLengthM: recNum(value.edgeLengthM, edgeSet),
          isEntryEdge: recBool(value.isEntryEdge, edgeSet),
          isExitEdge: recBool(value.isExitEdge, edgeSet),
          laneLengthM: recNum(value.laneLengthM, laneSet),
          laneCapacityVeh: recNum(value.laneCapacityVeh, laneSet),
          edgeCapacityPerLane: recNum(value.edgeCapacityPerLane, edgeSet),
          isPinchEdge: recBool(value.isPinchEdge, edgeSet),
          downstream1Hop,
          nextStraightEdge,
          corridors,
          freeFlowTravelSec: recNum(value.freeFlowTravelSec, edgeSet),
        });
      }
      if (kind === "m4") {
        exactKeys(value, ["tick", "byJunction"]);
        const byJunction = {};
        requireValid(value.byJunction && typeof value.byJunction === "object" && !Array.isArray(value.byJunction));
        requireValid(keys(value.byJunction).length === sortedJuncs.length);
        for (const jid of sortedJuncs) {
          requireValid(hasOwn(value.byJunction, jid));
          const row = value.byJunction[jid];
          exactKeys(row, M4_KEYS);
          requireValid(row.junctionId === jid && Array.isArray(row.legalPhases));
          requireValid(row.legalPhases.length >= 1 && row.legalPhases.length <= 4);
          const lp = row.legalPhases.map(p => { requireValid(Number.isInteger(p) && p >= 0 && p <= 3); return p; });
          requireValid(new Set(lp).size === lp.length);
          requireValid(Number.isInteger(row.phase) && row.phase >= 0 && row.phase <= 3);
          byJunction[jid] = {
            junctionId: jid,
            phase: row.phase,
            ageSec: finite(row.ageSec),
            legalPhases: lp,
            remainingMaxGreenSec: finite(row.remainingMaxGreenSec),
            nextSwitchableTick: finite(row.nextSwitchableTick),
          };
        }
        requireValid(value.tick === tick);
        return immutable({ tick: finite(value.tick), byJunction });
      }
      if (kind === "action") {
        requireValid(value && typeof value === "object" && !Array.isArray(value));
        requireValid(keys(value).length === sortedJuncs.length);
        const out = {};
        for (const jid of sortedJuncs) {
          requireValid(hasOwn(value, jid));
          const p = value[jid];
          requireValid(Number.isInteger(p) && p >= 0 && p <= 3);
          out[jid] = p;
        }
        return immutable(out);
      }
      return immutable(clone(value));
    };
  }

  function requireValid(condition) {
    if (!condition) throw new Error("Invalid request or response");
  }

  function reply(response) {
    const line = stringify(response) + "\n";
    requireValid(Buffer.byteLength(line) <= 8192);
    write(line);
  }

  let limit = 256 * 1024;
  const line = Buffer.alloc(limit);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let mode, step, ids;
  let tick = 0;
  let used = 0;

  async function handle(request) {
    if (!step) {
      const { type, topology, m3 } = request;
      mode = request.mode;
      requireValid(type === "init" && (mode === "full" || (mode === "m5_only" && m3)));
      requireValid(topology.schemaVersion === "3.0" && topology.tick === 0);
      ids = topology.junctions.map(j => j.junctionId).sort();
      requireValid(ids.length > 0 && new Set(ids).size === ids.length);
      limit = (mode === "full" ? 64 : 192) * 1024;
      const open = load(freeze(Object.create(null, math)), safeError, safeTypeError, safeRangeError);
      step = await open(request, makeProjector(topology));
      reply({ type: "ready", version: "3.0" });
      return;
    }

    requireValid(tick < 1680);
    if (mode === "full") {
      requireValid(request.type === "tick" && request.frame.tick === tick);
      const frame = request.frame;
      requireValid(tick !== 0 || frame.full === true);
      requireValid(frame.signals.length === ids.length);
      requireValid(frame.signals.every(signal => signal.legalPhases.length > 0));
    } else {
      requireValid(request.type === "tick_m5" && request.tick === tick);
      requireValid([request.m1, request.m2, request.m4].every(state => state.tick === tick));
    }

    const result = step(request);
    requireValid(result && typeof result === "object" && !Array.isArray(result));
    requireValid(keys(result).length === ids.length);
    const actions = Object.create(null);
    for (const id of ids) {
      const phase = result[id];
      requireValid(hasOwn(result, id) && Number.isInteger(phase) && phase >= 0 && phase <= 3);
      actions[id] = phase;
    }
    reply({ type: "action", tick, actions });
    tick += 5;
  }

  try {
    // Limit raw bytes including LF before decoding. Pipe chunks may split a UTF-8 code point.
    for await (const chunk of stdin) {
      let start = 0;
      while (start < chunk.length) {
        const lf = chunk.indexOf(10, start);
        const end = lf < 0 ? chunk.length : lf;
        const size = end - start;
        requireValid(used + size + 1 <= limit);
        used += chunk.copy(line, used, start, end);
        if (lf < 0) break;
        await handle(immutable(parse(decoder.decode(line.subarray(0, used)))));
        used = 0;
        start = lf + 1;
      }
    }
    requireValid(used === 0 && step);
  } catch {
    stderr.write("E_PROTOCOL_MALFORMED\n");
    process.exitCode = 1;
    stdin.destroy();
  }
}
