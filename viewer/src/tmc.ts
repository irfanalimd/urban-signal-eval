import { openCamera, type Clip } from "./camera.js";
import type { IncidentEvent, DiagFrame } from "./replay.js";
import { DioramaScene } from "./scene.js";
import { formatClock, icon, signal, text, type Icon } from "./instruments.js";
import { gateTargets, gridLabels, spread, roadName, type Target } from "./targets.js";
import {
  area,
  describeIncident,
  districtMenu,
  howToPlay,
  incidentEdges,
  progress,
  readings,
  results,
  pairSummary,
  signalInfo,
  tools,
  toPose,
  type Reading,
  type Tool,
  type TmcState,
} from "./shift.js";

type Panel = "help" | "districts" | "result" | "restart" | "paired";

async function request(path: string, data?: Record<string, unknown>, revision?: number) {
  const resp = await fetch(
    "/api/" + path,
    data
      ? {
          method: "POST",
          headers: { "content-type": "application/json", "x-shift-revision": String(revision) },
          body: JSON.stringify(data),
        }
      : { cache: "no-store" },
  );
  const body = await resp.json();
  if (!resp.ok) throw new Error(body.error ?? "The console did not accept this change.");
  return body;
}

function iconBtn(command: string, label: string, glyph: Icon) {
  return `<button class="icon-btn" data-op="${command}" aria-label="${label}" title="${label}">${icon(glyph)}</button>`;
}

function readout(title: string, glyph: Icon, name: keyof Reading, now: Reading, prev?: Reading) {
  const delta = prev && now[name] - prev[name];
  const diff = delta
    ? `<small class="delta ${delta > 0 ? "up" : "down"}">${delta > 0 ? "↑" : "↓"}${Math.abs(delta)}</small>`
    : "";
  return `<div class="readout ${name}"><span>${icon(glyph, 16)}${title}</span><strong>${now[name].toLocaleString("en-US")}</strong>${diff}</div>`;
}

function hit(
  parent: HTMLElement,
  t: Target,
  kind: "junction" | "edge",
  title: string,
  className: string,
  markup: string,
) {
  const el = document.createElement("button");
  el.className = "hitbox " + className;
  el.style.left = t.x + "px";
  el.style.top = t.y + "px";
  el.dataset.kind = kind;
  el.dataset.target = t.id;
  el.title = title;
  el.setAttribute("aria-label", title);
  el.innerHTML = markup;
  parent.append(el);
}

function mark(parent: HTMLElement, x: number, y: number, cls: string, html: string) {
  const badge = document.createElement("span");
  badge.className = "map-annotation " + cls;
  badge.style.left = x + "px";
  badge.style.top = y + "px";
  badge.innerHTML = html;
  parent.append(badge);
}

function exportJson(data: object, name: string) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function startTmcConsole(
  paneA: HTMLElement,
  overlay: HTMLElement,
  dock: HTMLElement,
  scoreModal: HTMLElement,
  topbar: HTMLElement,
  drawer: HTMLElement,
  deterministic: boolean,
) {
  document.body.classList.add("operator");
  topbar.className = "shift-top";
  topbar.innerHTML = signal + "<strong>Loading district…</strong>";
  drawer.className = "shift-rail";
  dock.className = "shift-dock";
  const modal = document.createElement("dialog");
  modal.id = "scoreModal";
  scoreModal.replaceWith(modal);
  const notice = document.createElement("div");
  notice.className = "shift-message";
  notice.setAttribute("role", "status");
  document.body.append(notice);
  const legend = document.createElement("div");
  legend.className = "map-legend";
  const compass = document.createElement("div");
  compass.className = "map-compass";
  compass.innerHTML = icon("compass", 19) + "N";
  paneA.append(legend, compass);
  let state = (await request("state")) as TmcState;
  const geometry = state.geometry!;
  const scene = new DioramaScene(
    paneA,
    geometry.meta,
    geometry.netPolylines,
    geometry.junctionPolygons,
    [],
    deterministic,
  );
  scene.setPreset("top");
  const labels = gridLabels(geometry.meta, scene.world.junctionCenters);
  let activeTool: Tool = "FAVOR_EW";
  let inspecting: string | null = null,
    focusRoad: string | null = null;
  let busy = false,
    dusk = false,
    camera = false;
  let message = "",
    timer = 0;
  let lastBest: number | undefined;
  const name = (id: string) => text(labels.names[id]);
  const describe = (eid: string) => text(roadName(labels, eid));
  const project = (id: string) => {
    const [x, z] = scene.world.junctionCenters[id]!;
    return scene.projectToScreen(x, z, 0.3);
  };
  const axisName = (axis: string) => (axis === "EW" ? "East–west" : "North–south");

  function feedback(value = "", type = "ok") {
    clearTimeout(timer);
    message = value;
    notice.className = "shift-message " + type;
    notice.textContent = message;
    if (value && type !== "busy")
      timer = window.setTimeout(
        () => {
          notice.textContent = "";
        },
        type === "error" ? 5000 : 2500,
      );
  }

  function setPending(pending: boolean, label = "") {
    busy = pending;
    document.body.classList.toggle("is-pending", pending);
    document.body.setAttribute("aria-busy", String(pending));
    const status = modal.querySelector(".modal-status");
    if (status) status.textContent = label;
    if (!modal.open) feedback(label, pending ? "busy" : "ok");
  }

  function openPanel(panel: Panel) {
    const contents =
      panel === "help"
        ? howToPlay(state)
        : panel === "districts"
          ? districtMenu(state)
          : panel === "result"
            ? results(state, lastBest)
            : panel === "paired"
              ? pairSummary(state)
              : `<div class="eyebrow">${text(area(state))}</div><h1>Restart this shift?</h1>
      <p>This discards your current edits and starts the same traffic at the first decision.</p>
      <div class="end-buttons"><button data-op="close">Keep playing</button>
      <button class="cta" data-op="restart">Restart shift ${icon("back", 17)}</button></div>`;
    modal.innerHTML =
      (panel === "result" || panel === "paired" ? "" : iconBtn("close", "Close", "close")) + contents;
    modal.className = "shift-dialog " + panel;
    modal.setAttribute("aria-label", panel === "result" ? "Shift complete" : panel);
    if (!modal.open) modal.showModal();
    modal.scrollTop = 0;
  }

  function header() {
    const campaign = state.campaign;
    const n = campaign ? String(campaign.pair + 1).padStart(2, "0") : "";
    const steps = Array.from(
      { length: state.windows },
      (_, i) => `<i class="${i < state.window ? "passed" : ""}"></i>`,
    ).join("");
    const label = `<span><small>${campaign ? "District " + n : "Operator"}</small><strong>${text(area(state))}</strong></span>`;
    topbar.innerHTML = `<div class="shift-brand">${signal}${campaign ? `<button data-op="districts" class="district-name" title="Switch practice district" aria-label="Switch practice district">${label}${icon("down", 16)}</button>` : label}</div>
      <div class="shift-clock">
        <span class="hold">${icon("pause", 15)}${state.done ? "Complete" : "Paused"}</span>
        <b>${formatClock(state.tick ?? 1680)}</b>
        <span class="divider"></span><div class="windows"><span>Decision <strong>${state.window}</strong> / ${state.windows}</span><div>${steps}</div></div>
      </div>
      <div class="shift-actions">
        ${campaign ? `<button data-op="camera" class="camera-btn" title="Replay the last 20 seconds [R]" aria-label="Street replay">${icon("play", 15)}<span>Street replay</span></button>` : ""}
        ${campaign ? iconBtn("askRestart", "Restart shift", "back") : ""}
        ${iconBtn("lighting", "Switch to " + (dusk ? "day" : "dusk"), dusk ? "sun" : "moon")}
        <button data-op="help" class="help-button">${icon("help", 18)}<span>How to play</span></button>
      </div>`;
    document.title = area(state) + " · Traffic control";
  }

  function rail() {
    const current = readings(state),
      previous = state.history?.at(-2);
    const incidents = incidentEdges(state);
    const links = Object.entries(state.links);
    const hot = links
      .filter(([, l]) => l.halted > 0)
      .sort(([a, l], [b, r]) => r.halted - l.halted || l.speed30Mps - r.speed30Mps || a.localeCompare(b))
      .slice(0, 3);
    if (focusRoad && !incidents.includes(focusRoad) && !hot.some(([id]) => id === focusRoad))
      focusRoad = null;
    const queueTable = `<section class="pressure"><div class="section-title"><h2>Heaviest queues</h2><small>Stopped</small></div>
      ${
        hot
          .map(
            ([
              id,
              l,
            ]) => `<button title="Locate this direction" class="queue-row ${focusRoad === id ? "located" : ""}" data-focus="${text(id)}">
       <i class="flow ${l.heat}"></i><span>${describe(id)}</span><small>${l.speed30Mps.toFixed(1)} m/s</small>
       <b>${l.halted}</b>${icon("locate", 15)}</button>`,
          )
          .join("") || "<p>No queues at this checkpoint.</p>"
      }
      <small class="rail-note">30 s mean speed · Select a road to locate it</small></section>`;
    const transit = state.vehicles
      .filter((v) => v.kind !== "car")
      .sort((a, b) => b.people - a.people || a.speedMps - b.speedMps || a.id - b.id);
    const priority = transit.find((v) => labels.roads[v.laneId.replace(/_[0-9]+$/, "")]?.to);
    const on = priority?.laneId.replace(/_[0-9]+$/, "");
    const next = on ? labels.roads[on]?.to : undefined;
    const kind = priority?.kind;
    const priorityCard =
      priority && on && next
        ? `<button class="dispatch" data-junction="${text(next)}" title="Inspect junction ${name(next)}">
       <span class="vehicle ${kind}">${icon(kind === "emerg" ? "ambulance" : "bus", 21)}</span>
       <span><strong>${kind === "emerg" ? "Ambulance" : priority.people + " bus riders"}</strong>
       <small>${describe(on)} · ${priority.speedMps.toFixed(1)} m/s</small></span>
       ${icon("arrow", 17)}</button>`
        : `<p class="quiet">No priority vehicles approaching a junction.</p>`;
    drawer.innerHTML = `<section class="overview">
      <div class="section-title"><h2>Network</h2><small>${state.vehicles.length} vehicles</small></div>
      <div class="readouts">
        ${readout("Stopped", "car", "halted", current, previous)}
        ${readout("Outside", "queue", "outside", current, previous)}
        ${readout("Bus riders", "bus", "busRiders", current, previous)}
        ${readout("Ambulances", "ambulance", "responders", current, previous)}
      </div>
    </section>
    <section class="dispatch-section"><div class="section-title"><h2>Dispatch</h2>
      <small class="incident-tag ${incidents.length ? "warning" : ""}">${incidents.length ? icon("warning", 13) + " Incident" : "No incident"}</small></div>
      ${
        incidents.length
          ? `<button class="restriction" data-focus="${text(incidents[0])}">${icon("warning", 20)}
        <span><strong>${describeIncident(state)}</strong><small>${incidents.map(describe).join("  ·  ")}</small></span>${icon("locate", 16)}</button>`
          : ""
      }
      ${priorityCard}
    </section>
    ${inspecting ? signalInfo(state, labels, inspecting) : queueTable}
    <section class="slots">
      ${(["directions", "gates"] as const)
        .map((kind) => {
          const dirs = kind === "directions";
          const current = dirs ? Object.keys(state.directions) : state.gates;
          return `<div class="slot-row"><span>${icon(dirs ? "ew" : "gates", 17)}${dirs ? "Priorities" : "Gates"} <b>${current.length} / ${state.limits[kind]}</b></span>
          <div>${current.map((id) => `<button data-clear="${text(id)}" data-slot="${kind}" title="Clear for one edit">${dirs ? name(id) + " " + text(state.directions[id]) : describe(id)} ${icon("close", 12)}</button>`).join("")}</div>
        </div>`;
        })
        .join("")}</section>`;
  }

  function toolbar() {
    const t = tools.find((t) => t.command === activeTool)!;
    const edits = state.clicksLeft;
    const last = state.window === state.windows;
    const help =
      !edits && activeTool !== "INSPECT" ? "No edits left. Inspect a junction or advance." : t.help;
    dock.innerHTML = `<div class="toolset">${tools
      .map(
        (
          tool,
          i,
        ) => `<button data-tool="${tool.command}" aria-pressed="${tool === t}" title="${tool.help} [${i + 1}]">
       ${icon(tool.glyph, 21)}<span>${tool.name}</span><kbd>${i + 1}</kbd></button>`,
      )
      .join("")}</div>
       <div class="edit-meter"><span><strong>${edits}</strong> / ${state.limits.clicks} edits left</span>
       <div>${Array.from({ length: state.limits.clicks }, (_, i) => `<i class="${i < edits ? "available" : ""}"></i>`).join("")}</div></div>
       <button id="advanceBtn" class="cta" data-op="advance" title="Run to ${formatClock(state.nextTick ?? 1680)} [Enter]">
        <span><strong>${last ? "Finish shift" : "Advance"}</strong><small>+${last ? "10" : "3"} min</small></span>${icon("arrow", 22)}</button>`;
    legend.innerHTML = `<span>${icon(t.glyph, 18)}${help}</span>`;
  }

  function mapTargets() {
    overlay.replaceChildren();
    const gateMode = activeTool === "GATE";
    const incidents = incidentEdges(state);
    const width = overlay.clientWidth,
      height = overlay.clientHeight;
    const raw = gateMode
      ? gateTargets(labels, project).filter((t) => state.links[t.id]?.gateable)
      : Object.keys(labels.names).map((id) => {
          const [x, y] = project(id);
          return { id, x, y };
        });
    const spots = spread(raw, width, height);
    const connectors: string[] = [];
    if (gateMode) {
      for (const id of Object.keys(labels.names)) {
        const [x, y] = project(id);
        mark(overlay, x, y, "station-mark", name(id));
      }
    }
    for (const spot of spots) {
      const id = spot.id;
      if (!gateMode) {
        const dir = state.directions[id];
        const cls = "control-node" + (dir ? " enabled" : "") + (inspecting === id ? " selected" : "");
        const label = dir ? icon(dir === "EW" ? "ew" : "ns", 15) : "";
        const [x, y] = project(id);
        if (Math.hypot(x - spot.x, y - spot.y) > 6)
          connectors.push(`<path d="M${x} ${y}L${spot.x} ${spot.y}"/>`);
        const title =
          (activeTool === "INSPECT"
            ? "Inspect"
            : activeTool === "FAVOR_EW"
              ? "Favor east–west at"
              : "Favor north–south at") +
          " " +
          labels.names[id] +
          (dir ? " · " + axisName(dir) + " active" : "");
        hit(overlay, spot, "junction", title, cls, `<span>${label}${name(id)}</span>`);
      } else {
        const link = state.links[id]!;
        const [x, z] = scene.world.edgeCenters[id]!;
        const [sx, sy] = scene.projectToScreen(x, z);
        connectors.push(`<path d="M${sx} ${sy}L${spot.x} ${spot.y}"/>`);
        const gated = state.gates.includes(id);
        const isInc = incidents.includes(id);
        const bearing = labels.roads[id]!.bearing;
        const cls =
          "control-gate " +
          link.heat +
          (gated ? " enabled" : "") +
          (isInc ? " incident" : "") +
          (focusRoad === id ? " selected" : "");
        hit(
          overlay,
          spot,
          "edge",
          (gated ? "Clear gate " : "Gate ") +
            roadName(labels, id) +
            (isInc ? " · Incident" : "") +
            " · " +
            link.speed30Mps.toFixed(1) +
            " m/s",
          cls,
          `<span>${isInc ? icon("warning", 12) : ""}<i style="transform:rotate(${-90 * bearing}deg)">${icon("arrow", 14)}</i>${name(labels.roads[id]!.to!)}</span>`,
        );
      }
    }
    if (connectors.length)
      overlay.insertAdjacentHTML(
        "afterbegin",
        `<svg class="map-leaders" width="${width}" height="${height}" aria-hidden="true">${connectors.join("")}</svg>`,
      );
    const roadMarkers: Target[] = [];
    for (const [id, link] of Object.entries(state.links)) {
      const coord = scene.world.edgeCenters[id];
      if (!coord) continue;
      const [sx, sy] = scene.projectToScreen(...coord);
      const q = link.outsidePeople;
      if (q > 0) mark(overlay, sx, sy, "outside-mark", "+" + q + " outside");
      if (gateMode) continue;
      const selected = focusRoad === id,
        incident = incidents.includes(id),
        gated = state.gates.includes(id);
      if (selected || incident || gated || link.speed30Mps < 5) roadMarkers.push({ id, x: sx, y: sy });
    }
    // Only place text where traffic calls for it. Separate the badges on opposite lanes.
    for (const m of spread(roadMarkers, width, height)) {
      const { id, x, y } = m;
      const link = state.links[id]!;
      const selected = focusRoad === id,
        incident = incidents.includes(id),
        gated = state.gates.includes(id);
      const direction = labels.roads[id]?.bearing ?? 0;
      const arrow = `<i style="transform:rotate(${-90 * direction}deg)">${icon("arrow", 13)}</i>`;
      const cls = selected ? "located" : incident ? "incident" : gated ? "gated" : "slow";
      const label = selected
        ? describe(id)
        : incident
          ? icon("warning", 14)
          : gated
            ? icon("gates", 14)
            : "";
      const speed = selected || link.speed30Mps < 5 ? link.speed30Mps.toFixed(1) : "";
      mark(
        overlay,
        x,
        y,
        "road-tag " + cls,
        `${selected ? "" : arrow}${label}${speed ? "<b>" + speed + "</b>" : ""}`,
      );
    }
  }

  function publishDebug() {
    (window as unknown as Record<string, unknown>).__VIEWER_DEBUG__ = {
      mode: "tmc",
      simTimeSec: state.tick ?? 1680,
      window: state.window,
      clicksLeft: state.clicksLeft,
      directions: state.directions,
      gates: state.gates,
      done: state.done,
      eventDigest: state.eventDigest ?? null,
      scoreSummary: state.scoreSummary ?? null,
      drawCalls: scene.drawCalls(),
      activeVehicles: state.vehicles.length,
      activeTool,
      inspecting,
      focusRoad,
      revision: state.revision,
      district: state.campaign?.pair ?? null,
      incidentCount: state.incidents.length,
      gateCount: Object.values(state.links).filter((l) => l.gateable).length,
      camera,
      modal: modal.open,
      panel: modal.open ? modal.classList.item(1) : null,
      busy,
      dusk,
    };
  }

  function renderWorld() {
    // The final screen retains the last observable checkpoint behind the dialog.
    const t = state.tick ?? state.history?.at(-1)?.tick ?? 1080;
    const signals: DiagFrame["signals"] = {},
      links: DiagFrame["links"] = {};
    for (const [id, s] of Object.entries(state.junctions))
      signals[id] = [s.phase, s.ageSec, s.phase, [s.phase]];
    for (const [id, l] of Object.entries(state.links)) {
      links[id] = [
        l.speed30Mps,
        l.occupancy30,
        l.heat === "red" ? 2 : l.heat === "amber" ? 1 : 0,
        0,
        l.halted,
        l.outsidePeople,
      ];
    }
    const visible: IncidentEvent[] = state.incidents.map((e) => ({
      ...e,
      capSpeed: 0,
      startSec: t,
      endSec: t,
    }));
    scene.world.updateSignals(signals, t);
    scene.world.updateHeat(links);
    scene.world.updateIncidents(visible, t);
    scene.fleet.update(state.vehicles.map(toPose), t);
    scene.render();
  }

  function draw(updateWorld = false) {
    header();
    toolbar();
    rail();
    if (updateWorld) renderWorld();
    mapTargets();
    if (state.done && !modal.open) {
      lastBest = progress(state);
      openPanel("result");
    }
    publishDebug();
  }

  function fit() {
    if (camera) return;
    scene.resize(paneA.clientWidth, paneA.clientHeight);
    scene.setZoom(1.17);
    renderWorld();
    mapTargets();
    publishDebug();
  }

  function chooseTool(next: Tool) {
    if (busy || state.done) return;
    if (next !== "INSPECT") inspecting = null;
    activeTool = next;
    focusRoad = null;
    feedback();
    toolbar();
    rail();
    mapTargets();
    publishDebug();
  }

  async function send(action: Tool | "ADVANCE", target?: string) {
    if (busy || state.done || modal.open) return;
    const advancing = action === "ADVANCE";
    const gating = action === "GATE";
    if (!advancing && state.clicksLeft === 0) {
      feedback("All four edits used. Advance for a fresh budget.", "error");
      return;
    }
    if (target && gating && !state.gates.includes(target) && state.gates.length === state.limits.gates) {
      feedback("Both gates are in use. Clear a gate first.", "error");
      return;
    }
    if (
      target &&
      !gating &&
      !state.directions[target] &&
      Object.keys(state.directions).length === state.limits.directions
    ) {
      feedback("All three priorities are in use. Clear one first.", "error");
      return;
    }
    const final = state.window === state.windows;
    setPending(
      true,
      advancing
        ? final
          ? "Finishing the shift…"
          : "Running to " + formatClock(state.nextTick!) + "…"
        : "",
    );
    try {
      const next = (await request(
        "action",
        { tick: state.tick, action, ...(target ? { target } : {}) },
        state.revision,
      )) as TmcState;
      state = next;
      setPending(false);
      if (advancing) {
        inspecting = null;
        focusRoad = null;
        activeTool = "FAVOR_EW";
      }
      draw(advancing);
      if (target) {
        const on = gating ? state.gates.includes(target) : !!state.directions[target];
        const location = gating ? roadName(labels, target) : labels.names[target]!;
        const tool = gating
          ? "Gate"
          : on
            ? axisName(state.directions[target]!) + " priority"
            : "Priority";
        feedback(location + " · " + tool + (on ? " active" : " cleared"));
      }
    } catch (err) {
      setPending(false);
      feedback((err as Error).message, "error");
    }
  }

  async function reset(options: Record<string, unknown>) {
    if (busy) return;
    setPending(true, "Preparing the shift…");
    try {
      const next = (await request("reset", options, state.revision)) as TmcState;
      if (next.campaign?.pair !== state.campaign?.pair) {
        // Recreate the WebGL context once for the new geometry.
        location.reload();
        return;
      }
      state = next;
      if (modal.open) modal.close();
      inspecting = focusRoad = null;
      activeTool = "FAVOR_EW";
      lastBest = undefined;
      setPending(false);
      draw(true);
    } catch (err) {
      setPending(false, (err as Error).message);
      if (!modal.open) feedback((err as Error).message, "error");
    }
  }

  async function showCamera() {
    if (!state.campaign || state.done || camera || busy) return;
    setPending(true, "Loading the last 20 seconds…");
    try {
      const clip = (await request("camera", {}, state.revision)) as Clip;
      const focus =
        inspecting ??
        focusRoad ??
        incidentEdges(state)[0] ??
        drawer.querySelector<HTMLElement>("[data-junction]")?.dataset.junction;
      setPending(false);
      camera = true;
      openCamera({
        div: paneA,
        scene,
        labels,
        geom: geometry,
        clip,
        focus,
        dusk,
        district: area(state),
        finish: () => {
          camera = false;
          fit();
        },
      });
      publishDebug();
    } catch (err) {
      camera = false;
      setPending(false);
      feedback((err as Error).message, "error");
    }
  }

  async function testBoth() {
    if (!state.campaign || !state.done) return;
    setPending(true, "Testing your plan against the other traffic conditions…");
    try {
      state.pairCheck ??= await request("paired", {}, state.revision);
      setPending(false);
      openPanel("paired");
      publishDebug();
    } catch (err) {
      setPending(false, (err as Error).message);
    }
  }

  async function compare() {
    if (!state.record) return;
    setPending(true, "Recording both shifts. The same traffic will run twice…");
    try {
      const pair = await request("replay", {}, state.revision);
      const params = new URLSearchParams({
        replay: pair.shift,
        compare: pair.neutral,
        t: "180",
        shift: "1",
      });
      location.assign("/?" + params);
    } catch (err) {
      setPending(false, (err as Error).message);
    }
  }

  function inspect(id: string) {
    inspecting = id;
    activeTool = "INSPECT";
    focusRoad = null;
    feedback();
    toolbar();
    rail();
    mapTargets();
    publishDebug();
  }

  modal.addEventListener("cancel", (e) => {
    if (state.done || busy) e.preventDefault();
    if (!busy && modal.classList.contains("paired")) {
      openPanel("result");
      publishDebug();
    }
  });
  modal.addEventListener("close", publishDebug);
  document.addEventListener("click", (e) => {
    const btn = (e.target as Element).closest<HTMLButtonElement>("button");
    if (!btn || busy || camera) return;
    // Pointer selection should not leave Enter bound to the previous edit.
    if (e.detail > 0) btn.blur();
    const d = btn.dataset;
    if (d.tool) {
      chooseTool(d.tool as Tool);
      return;
    }
    if (d.target) {
      if (activeTool === "INSPECT") inspect(d.target);
      else void send(activeTool, d.target);
    } else if (d.focus) {
      focusRoad = focusRoad === d.focus ? null : d.focus;
      if (activeTool === "GATE" && !state.links[d.focus]?.gateable) activeTool = "INSPECT";
      inspecting = null;
      feedback();
      toolbar();
      rail();
      mapTargets();
    } else if (d.junction) inspect(d.junction);
    else if (d.clear)
      void send(d.slot === "gates" ? "GATE" : (("FAVOR_" + state.directions[d.clear]) as Tool), d.clear);
    else if (d.district !== undefined) void reset({ pair: Number(d.district) });
    else
      switch (d.op) {
        case "advance":
          void send("ADVANCE");
          break;
        case "camera":
          void showCamera();
          break;
        case "help":
          openPanel("help");
          break;
        case "districts":
          openPanel("districts");
          break;
        case "askRestart":
          openPanel("restart");
          break;
        case "close":
          modal.close();
          break;
        case "restart":
          void reset({});
          break;
        case "retry":
          void reset({
            fromWindow: Number((modal.querySelector("#fromWindow") as HTMLSelectElement).value),
          });
          break;
        case "twin":
          void reset({ twin: true });
          break;
        case "lighting":
          dusk = !dusk;
          scene.setDusk(dusk);
          document.body.classList.toggle("dusk", dusk);
          draw(true);
          break;
        case "clearFocus":
          inspecting = focusRoad = null;
          rail();
          mapTargets();
          break;
        case "save":
          if (state.record)
            exportJson(
              state.record,
              "shift-" + state.campaign?.pair + "-" + state.record.eventDigest.slice(0, 8) + ".json",
            );
          break;
        case "compare":
          void compare();
          break;
        case "paired":
          void testBoth();
          break;
        case "results":
          openPanel("result");
          break;
      }
    publishDebug();
  });

  window.addEventListener("keydown", (e) => {
    if (camera || busy || e.altKey || e.ctrlKey || e.metaKey || e.repeat || modal.open || state.done)
      return;
    const tool = tools[Number(e.key) - 1];
    if (tool) {
      e.preventDefault();
      chooseTool(tool.command);
    }
    if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      void send("ADVANCE");
    }
    if (e.key.toLowerCase() === "r") void showCamera();
    if (e.key === "?") openPanel("help");
    if (e.key === "Escape") chooseTool("INSPECT");
  });

  document.fonts.ready.then(() => publishDebug());
  window.addEventListener("resize", fit);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
  fit();
  draw();
}
