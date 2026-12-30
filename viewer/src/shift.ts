import type { NetMeta, NetPolyline } from "./replay.js";
import type { InterpolatedPose } from "./interp.js";
import { icon, text, signed, formatClock, type Icon } from "./instruments.js";
import { type LabelMap, roadName } from "./targets.js";

export interface TmcState {
  window: number;
  windows: number;
  tick: number | null;
  done: boolean;
  clicksLeft: number;
  limits: { clicks: number; directions: number; gates: number };
  directions: Record<string, "EW" | "NS">;
  gates: string[];
  junctions: Record<string, { phase: number; ageSec: number }>;
  links: Record<
    string,
    {
      speed30Mps: number;
      occupancy30: number;
      heat: "clear" | "amber" | "red";
      gateable: boolean;
      outsidePeople: number;
      halted: number;
    }
  >;
  vehicles: Array<{
    id: number;
    x: number;
    y: number;
    angle: number;
    speedMps: number;
    laneId: string;
    kind: "car" | "bus" | "emerg";
    people: number;
  }>;
  incidents: Array<{ kind: "exit" | "mid_lane" | "dual"; target: string; scope: "edge" | "lane" }>;
  geometry?: {
    meta: NetMeta;
    netPolylines: Record<string, NetPolyline>;
    junctionPolygons: Record<string, Array<[number, number]>>;
  };
  eventDigest?: string;
  scoreSummary?: Score;
  revision: number;
  nextTick?: number;
  campaign?: {
    pair: number;
    districts: Array<{ name: string; pair: number; width: number; height: number }>;
    version: string;
  };
  history?: Reading[];
  events?: Array<{ action: string; target?: string; tick: number }>;
  record?: { disrupted: boolean; eventDigest: string };
  pairCheck?: {
    branches: Record<
      "ordinary" | "disrupted",
      {
        cost: number;
        automatic: number;
        gainPct: number;
        unfinishedDelta: number;
        busDelta: number;
        tailDelta: number;
      }
    >;
    geomR: number;
    gainPct: number;
    bothClear: boolean;
  };
  debrief?: {
    neutral: Score;
    gainPct: number;
    weightedMinutesSaved: number;
    awards: Record<"network" | "transit" | "tail", boolean>;
  };
}

interface Score {
  cost: number;
  mean_s: number;
  tail_s: number;
  bus_s: number;
  car_s: number;
  emerg_s: number;
  people: number;
  unfinished_people: number;
}
export interface Reading {
  tick: number;
  halted: number;
  outside: number;
  busRiders: number;
  responders: number;
}
export type Tool = "FAVOR_EW" | "FAVOR_NS" | "GATE" | "INSPECT";

export function toPose(v: TmcState["vehicles"][number]): InterpolatedPose {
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
  return {
    id: v.id,
    classByte: cls,
    xThree: v.x,
    zThree: -v.y,
    yawRad: -(v.angle * Math.PI) / 180,
    thetaDeg: v.angle,
    speedMps: v.speedMps,
    braking: v.speedMps < 1.0,
  };
}

export const tools: Array<{ command: Tool; name: string; glyph: Icon; help: string; detail: string }> = [
  {
    command: "FAVOR_EW",
    name: "East–west",
    glyph: "ew",
    help: "Pick a junction to favor east–west traffic.",
    detail:
      "Give east–west traffic longer greens and help buses and ambulances on that axis. Crossing traffic waits longer.",
  },
  {
    command: "FAVOR_NS",
    name: "North–south",
    glyph: "ns",
    help: "Pick a junction to favor north–south traffic.",
    detail: "Give north–south traffic the same priority. Switching an existing priority costs one edit.",
  },
  {
    command: "GATE",
    name: "Gate",
    glyph: "gates",
    help: "Each arrow names its destination. Pick one to slow inflow.",
    detail:
      "Meter traffic entering a busy block so it can drain. Each direction has its own arrow. Gating a clear road can create a new queue.",
  },
  {
    command: "INSPECT",
    name: "Inspect",
    glyph: "inspect",
    help: "Pick a junction to compare its four approaches.",
    detail:
      "See which streets are backed up and count the bus riders on each approach. Inspection is free.",
  },
];

export function area(state: TmcState) {
  const c = state.campaign;
  return c ? c.districts[c.pair]!.name : "Signal control";
}

export function describeIncident(s: TmcState) {
  const kind = s.incidents[0]?.kind;
  return kind === "exit"
    ? "Exit restriction"
    : kind === "dual"
      ? "Two restrictions"
      : "Lane restriction";
}

export function incidentEdges(s: TmcState) {
  return s.incidents.map((i) => (i.scope === "edge" ? i.target : i.target.replace(/_[0-9]+$/, "")));
}

export function readings(s: TmcState): Reading {
  return (
    s.history?.at(-1) ?? {
      tick: s.tick ?? 1080,
      halted: Object.values(s.links).reduce((v, e) => v + e.halted, 0),
      outside: Object.values(s.links).reduce((v, e) => v + e.outsidePeople, 0),
      busRiders: s.vehicles.reduce((v, a) => v + (a.kind === "bus" ? a.people : 0), 0),
      responders: s.vehicles.filter((v) => v.kind === "emerg").length,
    }
  );
}

export function signalInfo(s: TmcState, labels: LabelMap, id: string) {
  const sig = s.junctions[id];
  if (!sig) return "";
  const arrivals = Object.keys(labels.roads).filter((key) => labels.roads[key]!.to === id);
  const rows = arrivals.map((key) => {
    const link = s.links[key]!;
    const incoming = s.vehicles.filter((v) => v.laneId.startsWith(key + "_"));
    const riders = incoming.reduce((n, v) => n + (v.kind === "bus" ? v.people : 0), 0);
    const ambulances = incoming.filter((v) => v.kind === "emerg").length;
    return `<tr><td>${text(roadName(labels, key).split(" → ")[0])}${ambulances ? icon("ambulance", 14) : ""}</td>
      <td class="${link.heat}">${link.speed30Mps.toFixed(1)}</td><td>${link.halted}</td><td>${riders}</td></tr>`;
  });
  const phase = ["East–west", "East–west left turns", "North–south", "North–south left turns"][
    sig.phase
  ];
  return `<section class="inspect-box">
    <div class="section-title"><h2>Junction ${text(labels.names[id])}</h2>
      <button class="icon-btn" data-op="clearFocus" title="Close details" aria-label="Close details">${icon("close")}</button>
    </div>
    <p>${phase} · ${sig.ageSec}s green</p>
    <table><thead><tr><th>From</th><th>m/s</th><th>Stopped</th><th>Riders</th></tr></thead>
      <tbody>${rows.join("")}</tbody></table>
    ${s.campaign ? `<button data-op="camera" class="inspect-camera">${icon("play", 15)} Watch the last 20s</button>` : `<small>30 s speed · Stopped vehicles · Bus riders</small>`}
  </section>`;
}

function stars(earned: number) {
  return `<span class="stars" aria-label="${earned} of 3 stars">${[0, 1, 2]
    .map((i) => `<span class="${i < earned ? "won" : ""}">${icon("star", 19)}</span>`)
    .join("")}</span>`;
}

function personalKey(s: TmcState, pair: number, disrupted: boolean) {
  return ["signal", "best", s.campaign?.version, pair, disrupted ? "incident" : "ordinary"].join("/");
}

function best(s: TmcState, pair: number, disrupted: boolean) {
  try {
    const value = JSON.parse(localStorage.getItem(personalKey(s, pair, disrupted)) ?? "null");
    if (
      value &&
      Number.isFinite(value.cost) &&
      Number.isInteger(value.stars) &&
      value.stars >= 0 &&
      value.stars <= 3
    ) {
      return value as { cost: number; stars: number };
    }
  } catch {
    /* no persistent storage available */
  }
  return null;
}

export function progress(s: TmcState) {
  if (!s.campaign || !s.record || !s.debrief || !s.scoreSummary) return;
  const pair = s.campaign.pair;
  const old = best(s, pair, s.record.disrupted);
  const cost = s.scoreSummary.cost;
  const earned = Object.values(s.debrief.awards).filter(Boolean).length;
  try {
    localStorage.setItem(
      personalKey(s, pair, s.record.disrupted),
      JSON.stringify({
        cost: Math.min(old?.cost ?? Infinity, cost),
        stars: Math.max(old?.stars ?? 0, earned),
      }),
    );
    return old?.cost;
  } catch {
    return;
  }
}

export function districtMenu(s: TmcState) {
  if (!s.campaign) return "";
  const c = s.campaign;
  const completed = c.districts.filter((d) => best(s, d.pair, true) || best(s, d.pair, false)).length;
  const districts = c.districts.map((d) => {
    const records = [best(s, d.pair, true), best(s, d.pair, false)];
    const played = records.filter(Boolean).length;
    const cleared = mastery(s, d.pair);
    return `<button data-district="${d.pair}" class="district-choice ${d.pair === c.pair ? "here" : ""}">
      <span class="map-index">${String(d.pair + 1).padStart(2, "0")}</span>
      <span><strong>${text(d.name)}</strong><small>${d.width} × ${d.height} grid · ${cleared ? "Both futures cleared" : played === 2 ? "Both played" : played ? "1 shift played" : "Unplayed"}</small></span>
      ${stars(Math.max(...records.map((r) => r?.stars ?? 0)))}${icon("arrow", 16)}
    </button>`;
  });
  return `<div class="eyebrow">Practice · ${completed} of ${districts.length} played</div>
    <h1>Choose a district</h1><p>Start a fresh shift. Unsaved actions in the current shift will be lost.</p>
    <div class="choices">${districts.join("")}</div>
    <small>Best stars on this browser. Clear both futures by beating automatic with the same edits on both shifts.</small>`;
}

export function howToPlay(s: TmcState) {
  return `<div class="eyebrow">Operator guide · ${s.windows} decisions</div>
    <h1>Keep the district moving</h1><p>Beat the automatic controller on the same traffic. Every journey counts from requested departure. A packed bus can carry 54 riders. One ambulance counts as 80.</p>
    <div class="guide">${tools.map((t, i) => `<div>${icon(t.glyph, 24)}<span><b>${i + 1} · ${t.name}</b>${t.detail}</span></div>`).join("")}</div>
    <p>Time is paused. Use up to ${s.limits.clicks} edits, with ${s.limits.directions} priorities and ${s.limits.gates} gates active at once. Clicking an active control clears it (clearing also uses 1 edit). Your settings carry over.</p>
    <p>Press <kbd>Enter</kbd> to advance three minutes. After decision six, your settings run for ten minutes through the end of the shift.</p>
    ${s.campaign ? `<p>You earn a star for a lower overall cost without leaving more people unfinished. Gain the other two by also improving bus trips and the slowest tenth of journeys.</p>` : ""}
    <button data-op="close" class="cta">Back to the map ${icon("arrow", 17)}</button>`;
}

export function results(s: TmcState, previous?: number) {
  const score = s.scoreSummary!,
    comparison = s.debrief;
  const metrics: Array<[keyof Score, string]> = [
    ["cost", "Overall cost"],
    ["mean_s", "Mean trip"],
    ["tail_s", "Slowest 10%"],
    ["bus_s", "Bus riders"],
    ["emerg_s", "Ambulances"],
    ["car_s", "Cars"],
    ["unfinished_people", "Unfinished riders"],
  ];
  const rows = metrics.map(([key, title]) => {
    const n = comparison?.neutral[key];
    const value = score[key];
    const unit = key === "unfinished_people" ? "" : "s";
    const prec = unit ? 1 : 0;
    const delta = n === undefined ? 0 : value - n;
    return `<tr><td>${title}</td><td>${value.toFixed(prec)}${unit}</td>
      ${n === undefined ? "" : `<td>${n.toFixed(prec)}${unit}</td><td class="${delta < 0 ? "better" : delta > 0 ? "worse" : ""}">${signed(delta, prec)}${unit}</td>`}</tr>`;
  });
  const gain = comparison?.gainPct ?? 0;
  const earned = comparison ? Object.values(comparison.awards).filter(Boolean).length : 0;
  const title = !comparison
    ? "Shift complete"
    : gain === 0
      ? "Tied with automatic"
      : `${Math.abs(gain).toFixed(2)}% ${gain > 0 ? "lower" : "higher"} cost`;
  const minutes = comparison?.weightedMinutesSaved ?? 0;
  const campaign = s.campaign;
  const next = campaign && campaign.districts[(campaign.pair + 1) % campaign.districts.length]!;
  const changed = s.events?.filter((e) => e.action !== "ADVANCE").length ?? 0;
  return `<div class="eyebrow">${text(area(s))} · ${s.record ? (s.record.disrupted ? "Disrupted" : "Ordinary") + " · " : ""}Shift complete</div>
    <div class="section-title"><h1>${title}</h1>${comparison ? stars(earned) : ""}</div>
    ${
      comparison
        ? `<p>${Math.abs(minutes).toFixed(1)} weighted trip minutes ${minutes < 0 ? "added" : "saved"} · ${changed} edits${previous === undefined ? "" : score.cost < previous ? " · Personal best" : " · Best " + Math.min(previous, score.cost).toFixed(1) + "s"}</p>
      <div class="awards">${(
        [
          ["network", "Network"],
          ["transit", "Bus riders"],
          ["tail", "Slowest 10%"],
        ] as const
      )
        .map(
          ([key, name]) =>
            `<span class="${comparison.awards[key] ? "won" : ""}">${icon("star", 15)}${name}</span>`,
        )
        .join("")}</div>`
        : ""
    }
    <table class="outcomes"><thead><tr><th>Measure</th><th>Your shift</th>${comparison ? "<th>Automatic</th><th>Change</th>" : ""}</tr></thead><tbody>${rows.join("")}</tbody></table>
    <small>Lower is better. Cost weights the mean trip at 80% and the slowest tenth at 20%. Each unfinished trip adds 480 s to elapsed time.${comparison && score.unfinished_people > comparison.neutral.unfinished_people ? " Leaving more riders unfinished forfeits stars." : ""}</small>
    ${
      next
        ? `<div class="pair-action"><span><strong>Both futures</strong><small>Test your exact edits with and without the incident.</small></span><button data-op="paired">${s.pairCheck ? "See results" : "Test plan"} ${icon("arrow", 16)}</button></div>
    <div class="rewind"><label for="fromWindow">Retry from</label>
      <select id="fromWindow">${Array.from({ length: s.windows }, (_, i) => `<option value="${i + 1}">${i + 1} · ${formatClock((i + 1) * 180)}</option>`).join("")}</select>
      <button data-op="retry">${icon("back", 16)} Retry</button><button data-op="twin">${icon("compare", 16)} Play ${s.record?.disrupted ? "ordinary" : "disrupted"}</button></div>
    <div class="end-buttons"><button data-op="save" title="Download shift JSON">${icon("save", 17)} Save record</button>
      <button data-op="compare">${icon("play", 16)} Compare replays</button>
      <button class="cta" data-district="${next.pair}">Next district ${icon("arrow", 17)}</button></div>`
        : `<p class="modal-note">Single-shift evaluation complete. Final score recorded above.</p>`
    }
    <div role="status" class="modal-status"></div>`;
}

function mastery(s: TmcState, pair: number) {
  const key = ["signal", "cleared", s.campaign?.version, pair].join("/");
  try {
    if (s.pairCheck?.bothClear && pair === s.campaign?.pair) localStorage.setItem(key, "yes");
    return localStorage.getItem(key) === "yes";
  } catch {
    return false;
  }
}

export function pairSummary(s: TmcState) {
  const report = s.pairCheck!;
  mastery(s, s.campaign!.pair);
  const { ordinary, disrupted } = report.branches;
  const rows = (
    [
      ["Ordinary", ordinary],
      ["Disrupted", disrupted],
    ] as const
  )
    .map(([title, b]) => {
      const won = b.gainPct > 0 && b.unfinishedDelta <= 0;
      return `<tr><td>${title}</td><td>${b.cost.toFixed(1)}s</td><td>${b.automatic.toFixed(1)}s</td>
     <td class="${won ? "better" : "worse"}">${signed(b.gainPct, 2)}%</td>
     <td class="${b.unfinishedDelta > 0 ? "worse" : ""}">${signed(b.unfinishedDelta, 0)}</td></tr>`;
    })
    .join("");
  const waiting = ordinary.unfinishedDelta > 0 || disrupted.unfinishedDelta > 0;
  const weaker = ordinary.gainPct < disrupted.gainPct ? "ordinary" : "disrupted";
  return `<div class="eyebrow">${text(area(s))} · Same plan · Both futures</div>
      <h1>${report.bothClear ? "Both futures cleared" : "Can you beat both shifts?"}</h1>
      <p>All six decisions replayed on identical travel demand with and without the incident.</p>
      <table class="outcomes"><thead><tr><th>Traffic</th><th>Plan</th><th>Automatic</th><th>Gain</th><th>Δ unfinished</th></tr></thead><tbody>${rows}</tbody></table>
      <p><strong>${signed(report.gainPct, 2)}% combined gain</strong> · ${report.geomR.toFixed(4)} cost ratio</p>
      <small>Combined gain uses the geometric mean of both cost ratios. Positive gain means lower cost. The last column compares unfinished riders against automatic control.</small>
      <p>${report.bothClear ? "Your plan cut cost without increasing unfinished travel on either shift." : waiting ? "Reduce unfinished journeys on both shifts, then lower both costs." : "Your plan must beat automatic twice. Review the " + weaker + " shift and try a different decision."}</p>
      <div class="end-buttons"><button data-op="results">${icon("prev", 16)} Debrief</button>
      <button data-op="twin">Play ${s.record?.disrupted ? "ordinary" : "disrupted"}</button><button class="cta" data-op="restart">Try again ${icon("back", 16)}</button></div>
      <div role="status" class="modal-status"></div>`;
}
