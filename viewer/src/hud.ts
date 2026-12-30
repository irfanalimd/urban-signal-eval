import type { DiagFrame, ReplayData } from "./replay.js";
import { formatClock, icon, signed, text } from "./instruments.js";
import { roadName, type LabelMap } from "./targets.js";

export { formatClock };

const PHASE_NAMES = ["EW Thru", "EW Left", "NS Thru", "NS Left"] as const;

export interface TimelineEvent {
  sec: number;
  kind: "incident" | "cleared" | "divergence" | "spillback" | "emergency";
  label: string;
  color: string;
  target?: string;
}

export function extractTimelineEvents(primary: ReplayData, secondary: ReplayData | null): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  for (const inc of primary.header.incidentEvents) {
    events.push({
      sec: inc.startSec,
      kind: "incident",
      label: `Incident (${inc.kind.replace("_", " ")})`,
      color: "#ffd078",
      target: inc.scope === "lane" ? inc.target.replace(/_\d+$/, "") : inc.target,
    });
    events.push({
      sec: inc.endSec,
      kind: "cleared",
      label: "Incident cleared",
      color: "#94a3b8",
    });
  }

  // First action divergence between primary and secondary replay (when both present)
  if (secondary) {
    const n = Math.min(primary.diag.length, secondary.diag.length);
    outer: for (let i = 0; i < n; i++) {
      const da = primary.diag[i]!;
      const db = secondary.diag[i]!;
      for (const [jid, sa] of Object.entries(da.signals)) {
        const sb = db.signals[jid];
        if (sb && sa[2] !== sb[2]) {
          events.push({
            sec: da.t,
            kind: "divergence",
            label: "First action divergence",
            color: "#7acffa",
            target: jid,
          });
          break outer;
        }
      }
    }
  }

  // First left-turn pocket spillback (left-turn occupancy >= 0.80) from observed/1 telemetry
  outerSpill: for (const d of primary.diag) {
    if (!d.approaches) continue;
    for (const [eid, row] of Object.entries(d.approaches)) {
      if (row[5] >= 0.8) {
        events.push({
          sec: d.t,
          kind: "spillback",
          label: "First turn-pocket spillback",
          color: "#ff977d",
          target: eid,
        });
        break outerSpill;
      }
    }
  }

  // First emergency dispatch (earliest ambulance appearance)
  const seenAmb = new Set<number>();
  for (const f of primary.frames) {
    for (const v of f.vehicles) {
      if (v.classByte === 20 && !seenAmb.has(v.id)) {
        seenAmb.add(v.id);
        events.push({
          sec: f.simSec,
          kind: "emergency",
          label: seenAmb.size === 1 ? "Emergency dispatch" : `Ambulance #${seenAmb.size}`,
          color: "#ef4444",
        });
      }
    }
  }

  return events.sort((a, b) => a.sec - b.sec);
}

function metricDelta(a: number | undefined, b: number | undefined, suffix = "s"): string {
  if (a === undefined || b === undefined) return "—";
  const diff = a - b;
  const cls = Math.abs(diff) < 0.05 ? "" : diff < 0 ? "good" : "bad";
  return `<span class="rl-delta ${cls}">${signed(diff, 1)}${suffix}</span>`;
}

export function renderOverviewRail(
  drawer: HTMLElement,
  primary: ReplayData,
  secondary: ReplayData | null,
  diagA: DiagFrame | undefined,
  diagB: DiagFrame | undefined,
  labels: LabelMap,
  events: TimelineEvent[],
  simTime: number,
  onJump: (sec: number, target?: string) => void,
) {
  const sA = primary.header.scoreSummary;
  const sB = secondary?.header.scoreSummary;
  const pct =
    sA.cost !== undefined && sB?.cost
      ? ((sA.cost - sB.cost) / sB.cost) * 100
      : null;

  const liveHaltedA = diagA ? Math.round(Object.values(diagA.links).reduce((s, r) => s + r[4], 0)) : 0;
  const liveOutA = diagA ? Math.round(Object.values(diagA.outside).reduce((s, n) => s + n, 0)) : 0;
  const liveHaltedB = diagB ? Math.round(Object.values(diagB.links).reduce((s, r) => s + r[4], 0)) : null;
  const liveOutB = diagB ? Math.round(Object.values(diagB.outside).reduce((s, n) => s + n, 0)) : null;
  const liveBus = diagA?.approaches
    ? Math.round(Object.values(diagA.approaches).reduce((s, r) => s + r[2], 0))
    : 0;
  const liveAmb = diagA?.approaches
    ? Object.values(diagA.approaches).reduce((s, r) => s + r[3], 0)
    : 0;

  const headline =
    pct === null
      ? `<div class="rl-hero-stat"><strong>${(sA.cost ?? 0).toFixed(1)}s</strong><span>Weighted episode cost</span></div>`
      : `<div class="rl-hero-stat"><strong class="${pct <= 0 ? "good" : "bad"}">${signed(pct, 2)}%</strong><span>vs ${text(secondary!.header.label)} (${(sA.cost ?? 0).toFixed(1)}s vs ${sB!.cost!.toFixed(1)}s)</span></div>`;

  const eventRows = events.slice(0, 10).map((ev, i) => {
    const active = Math.abs(ev.sec - simTime) <= 4 ? "active" : "";
    const place = ev.target
      ? (labels.names[ev.target] ?? roadName(labels, ev.target))
      : "";
    return `<button type="button" class="rl-event ${active}" data-ev="${i}">
      <span class="rl-dot" style="background:${ev.color}"></span>
      <span class="rl-ev-label">${text(ev.label)}${place ? ` · ${text(place)}` : ""}</span>
      <span class="rl-ev-time">${formatClock(ev.sec)}</span>
    </button>`;
  }).join("");

  drawer.innerHTML = `
    <div class="rl-section">
      <div class="rl-section-head"><span>Summary</span><small>${text(primary.header.disrupted ? "Disrupted" : "Ordinary")}</small></div>
      ${headline}
      <table class="rl-table">
        <thead><tr><th>Metric</th><th>${text(primary.header.label)}</th>${sB ? `<th>${text(secondary!.header.label)}</th><th>Δ</th>` : ""}</tr></thead>
        <tbody>
          <tr><td title="Weighted episode cost: 80% mean trip time + 20% slowest tenth (lower is better)">Cost C</td><td>${(sA.cost ?? 0).toFixed(1)}s</td>${sB ? `<td>${(sB.cost ?? 0).toFixed(1)}s</td><td>${metricDelta(sA.cost, sB.cost)}</td>` : ""}</tr>
          <tr><td title="Mean car journey time from requested departure">Cars</td><td>${(sA.car_s ?? 0).toFixed(1)}s</td>${sB ? `<td>${(sB.car_s ?? 0).toFixed(1)}s</td><td>${metricDelta(sA.car_s, sB.car_s)}</td>` : ""}</tr>
          <tr><td title="Person-weighted mean bus rider journey time">Buses</td><td>${(sA.bus_s ?? 0).toFixed(1)}s</td>${sB ? `<td>${(sB.bus_s ?? 0).toFixed(1)}s</td><td>${metricDelta(sA.bus_s, sB.bus_s)}</td>` : ""}</tr>
          <tr><td title="Mean ambulance response time (each ambulance counts as 80 riders)">Emerg</td><td>${(sA.emerg_s ?? 0).toFixed(1)}s</td>${sB ? `<td>${(sB.emerg_s ?? 0).toFixed(1)}s</td><td>${metricDelta(sA.emerg_s, sB.emerg_s)}</td>` : ""}</tr>
          <tr><td title="Unfinished rider weight at 28:00 (each carries a 480s penalty)">Unfin.</td><td>${sA.unfinished_people ?? 0}</td>${sB ? `<td>${sB.unfinished_people ?? 0}</td><td>${metricDelta(sA.unfinished_people, sB.unfinished_people, "")}</td>` : ""}</tr>
        </tbody>
      </table>
    </div>
    <div class="rl-section">
      <div class="rl-section-head"><span>Live at ${formatClock(simTime)}</span><small>Click any junction to inspect</small></div>
      <div class="rl-live-grid">
        <div class="rl-kpi"><span>${icon("car", 15)} Stopped</span><strong>${liveHaltedA}${liveHaltedB !== null ? ` <small>vs ${liveHaltedB}</small>` : ""}</strong></div>
        <div class="rl-kpi"><span>${icon("queue", 15)} Outside</span><strong>${liveOutA}${liveOutB !== null ? ` <small>vs ${liveOutB}</small>` : ""}</strong></div>
        <div class="rl-kpi"><span>${icon("bus", 15)} Bus riders</span><strong>${liveBus}</strong></div>
        <div class="rl-kpi"><span>${icon("ambulance", 15)} Ambulances</span><strong>${liveAmb}</strong></div>
      </div>
    </div>
    <div class="rl-section">
      <div class="rl-section-head"><span>Key moments</span><small>[ / ] to jump</small></div>
      <div class="rl-events">${eventRows || `<div class="rl-empty">No special events recorded.</div>`}</div>
    </div>
  `;
  drawer.classList.remove("hidden");
  drawer.querySelectorAll<HTMLButtonElement>("[data-ev]").forEach(btn => {
    btn.addEventListener("click", () => {
      const ev = events[Number(btn.dataset.ev)];
      if (ev) onJump(ev.sec, ev.target);
    });
  });
}

export function renderInspectorRail(
  drawer: HTMLElement,
  jid: string,
  primary: ReplayData,
  secondary: ReplayData | null,
  diagA: DiagFrame | undefined,
  diagB: DiagFrame | undefined,
  labels: LabelMap,
  onClose: () => void,
  onStreetFocus: (jid: string) => void,
) {
  const spec = primary.header.meta.specs[jid];
  const sigA = diagA?.signals[jid];
  if (!spec || !sigA) return;
  const sigB = diagB?.signals[jid];
  const [phase, age, chosen, legal] = sigA;
  const con = diagA?.constraints?.[jid];
  const diverged = sigB !== undefined && sigB[2] !== chosen;
  const name = labels.names[jid] ?? jid;

  const rows = spec.in.map((edge, idx) => {
    const lk = diagA?.links[edge] ?? [0, 0, 0, 0, 0, 0];
    const ap = diagA?.approaches?.[edge];
    const dir = roadName(labels, edge);
    const confPct = ap ? Math.round(ap[0] * 100) : 100;
    const stale = ap ? ap[7] : 0;
    const qVel = ap ? signed(ap[1], 2) : "—";
    const bus = ap ? ap[2] : 0;
    const amb = ap ? ap[3] : 0;
    const eta = ap && ap[4] !== null ? `${ap[4].toFixed(1)}s` : "—";
    const leftOcc = ap ? Math.round(ap[5] * 100) : 0;
    const travel = ap ? `${ap[6].toFixed(1)}s` : "—";
    const heatCls = lk[2] === 2 ? "hot" : lk[2] === 1 ? "warm" : "";
    const leftCls = leftOcc >= 75 ? "hot" : "";
    const sensorCls = stale > 0 ? "warn" : "";
    return `
      <div class="rl-approach ${heatCls}">
        <div class="rl-app-head">
          <strong>${["EB", "NB", "WB", "SB"][idx]} · ${text(dir)}</strong>
          <span class="rl-speed">${lk[0].toFixed(1)} m/s</span>
        </div>
        <div class="rl-app-stats">
          <span title="Observed vehicles / stopped vehicles on this approach">Veh/Stop <b>${Math.round(lk[3])}/${Math.round(lk[4])}</b></span>
          <span title="Mean lane occupancy (% of storage full)">Occ <b>${Math.round(lk[1] * 100)}%</b></span>
          <span class="${leftCls}" title="Left-turn pocket occupancy (spillback risk >= 80%)">Left bay <b>${leftOcc}%</b></span>
          <span title="15 s queue growth rate in halted vehicles per second">qVel <b>${qVel}/s</b></span>
          <span title="M3 dynamic travel time along this road segment">M3 tt <b>${travel}</b></span>
          <span title="People waiting off-map to enter this entry road">Out <b>${Math.round(lk[5])}</b></span>
          ${bus > 0 ? `<span class="bus" title="Extra bus passengers approaching">Bus <b>${bus}</b></span>` : ""}
          ${amb > 0 ? `<span class="amb" title="Minimum ambulance ETA to stop line">Amb <b>${eta}</b></span>` : ""}
          <span class="${sensorCls}" title="Sensor confidence (decays during detector dropouts; t = stale ticks)">Conf <b>${confPct}%${stale > 0 ? ` (${stale}t)` : ""}</b></span>
        </div>
      </div>
    `;
  }).join("");

  drawer.innerHTML = `
    <div class="rl-inspect-head">
      <div>
        <small>Causal M1–M5 Inspector · ${formatClock(diagA?.t ?? 0)}</small>
        <h3>Junction ${text(name)} <span class="rl-raw">${text(jid)}</span></h3>
      </div>
      <div class="rl-inspect-btns">
        <button id="drawerStreet" type="button" title="Street close-up">${icon("locate", 16)}</button>
        <button id="drawerClose" type="button" title="Back to overview">${icon("close", 16)}</button>
      </div>
    </div>
    <div class="rl-section">
      <div class="rl-section-head">
        <span>M4 Safety &amp; M5 Choice</span>
        ${diverged ? `<span class="rl-badge-div">DIVERGED</span>` : ""}
      </div>
      <table class="rl-table">
        <tr><td>Active phase</td><td><b>${PHASE_NAMES[phase]}</b> (p${phase}, age ${age}s)</td></tr>
        <tr><td>M5 chosen</td><td><b>${PHASE_NAMES[chosen]}</b> (p${chosen})${sigB ? ` · ${text(secondary!.header.label)}: <b>p${sigB[2]}</b>` : ""}</td></tr>
        <tr><td>Legal phases</td><td>${legal.map(p => `p${p}`).join(", ")}</td></tr>
        ${con ? `<tr><td>Next switch / Max left</td><td>${formatClock(con[0])} / ${con[1]}s</td></tr>` : ""}
      </table>
    </div>
    <div class="rl-section">
      <div class="rl-section-head"><span>M1–M3 Observed Approaches</span><small>causal/1</small></div>
      <div class="rl-approaches">${rows}</div>
    </div>
  `;
  drawer.classList.remove("hidden");
  drawer.querySelector("#drawerClose")?.addEventListener("click", onClose);
  drawer.querySelector("#drawerStreet")?.addEventListener("click", () => onStreetFocus(jid));
}
