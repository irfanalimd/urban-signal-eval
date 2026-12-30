import { decodeReplayBytes, playable, type DiagFrame, type ReplayData } from "./replay.js";
import { buildInternalArcs, sampleFrames, type InternalArc } from "./interp.js";
import { DioramaScene } from "./scene.js";
import { extractTimelineEvents, formatClock, renderInspectorRail, renderOverviewRail, type TimelineEvent } from "./hud.js";
import { icon, signal, text } from "./instruments.js";
import { gridLabels, roadName, spread, type LabelMap } from "./targets.js";

type CompareMode = "solo" | "starter" | "twin" | "custom";
type CameraView = "top" | "iso" | "street";

interface PaneState {
  data: ReplayData;
  arcs: InternalArc[];
  scene: DioramaScene;
  labels: LabelMap;
}

export function startReplayLab(
  paneA: HTMLElement,
  paneB: HTMLElement,
  labelA: HTMLElement,
  labelB: HTMLElement,
  overlay: HTMLElement,
  drawer: HTMLElement,
  dock: HTMLElement,
  topbar: HTMLElement,
  deterministic: boolean,
) {
  document.body.classList.add("replay-lab");
  dock.classList.remove("hidden");
  drawer.classList.remove("hidden");

  const params = new URLSearchParams(location.search);
  const urlA = params.get("replay");
  const urlStarter = params.get("starter");
  const urlTwin = params.get("twin");
  const urlCompare = params.get("compare");
  const initPreset = (params.getAll("preset").at(-1) as CameraView | undefined) ?? "iso";
  const initTheme = params.getAll("theme").at(-1) ?? null;
  const initFocus = params.get("focus");
  const initZoom = params.get("zoom");
  const initPanX = params.get("panx");
  const initPanZ = params.get("panz");
  const initInspect = params.get("inspect");
  const initModeParam = params.get("view") as CompareMode | null;
  const fromShift = params.get("shift") === "1";

  const tracks: Partial<Record<"primary" | "starter" | "twin" | "custom", ReplayData>> = {};
  let a: PaneState | null = null;
  let b: PaneState | null = null;
  let compareMode: CompareMode = "solo";
  let cameraView: CameraView = initPreset === "top" || initPreset === "street" ? initPreset : "iso";
  let simTime = Math.max(1, Math.min(1680, Number(params.get("t") ?? "1") || 1));
  let playing = false;
  let speed = 1;
  let selectedJid: string | null = null;
  let streetTargetId: string | null = null;
  let events: TimelineEvent[] = [];
  let noticeTimer = 0;
  let lastWallMs = 0;

  const toast = document.createElement("div");
  toast.className = "rl-toast hidden";
  toast.setAttribute("role", "status");
  document.body.append(toast);

  function showToast(msg: string, isError = false) {
    toast.textContent = msg;
    toast.classList.toggle("error", isError);
    toast.classList.remove("hidden");
    window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => toast.classList.add("hidden"), 3800);
  }

  function diagAt(data: ReplayData, t: number): DiagFrame | undefined {
    const idx = Math.max(0, Math.min(data.diag.length - 1, Math.floor(t / 5)));
    return data.diag[idx];
  }

  function mountPane(container: HTMLElement, data: ReplayData, existing: PaneState | null): PaneState {
    if (existing) {
      existing.scene.dispose();
      container.querySelector("canvas")?.remove();
    }
    const scene = new DioramaScene(
      container,
      data.header.meta,
      data.header.netPolylines,
      data.header.junctionPolygons,
      data.header.incidentEvents,
      deterministic,
    );
    const labels = gridLabels(data.header.meta, scene.world.junctionCenters);
    return { data, arcs: buildInternalArcs(data.header.netPolylines), scene, labels };
  }

  function streetLocations() {
    if (!a) return [] as Array<{ id: string; pos: [number, number]; title: string }>;
    const locs: Array<{ id: string; pos: [number, number]; title: string }> = [];
    for (const inc of a.data.header.incidentEvents) {
      const eid = inc.scope === "lane" ? inc.target.replace(/_\d+$/, "") : inc.target;
      const pos = a.scene.world.edgeCenters[eid];
      if (pos && !locs.some(l => l.id === eid)) {
        locs.push({ id: eid, pos, title: `Incident · ${roadName(a.labels, eid)}` });
      }
    }
    for (const [jid, pos] of Object.entries(a.scene.world.junctionCenters).sort(([x], [y]) =>
      (a!.labels.names[x] ?? x).localeCompare(a!.labels.names[y] ?? y),
    )) {
      locs.push({ id: jid, pos, title: `Junction ${a.labels.names[jid] ?? jid}` });
    }
    return locs;
  }

  function applyCameraView(view: CameraView, targetId?: string | null) {
    if (!a) return;
    cameraView = view;
    if (view === "top") {
      a.scene.setPreset("top");
      a.scene.focusAt(a.scene.world.center.x, a.scene.world.center.z);
      a.scene.setZoom(1.0);
    } else if (view === "iso") {
      a.scene.setPreset("iso");
      a.scene.focusAt(a.scene.world.center.x, a.scene.world.center.z);
      a.scene.setZoom(1.0);
    } else {
      const locs = streetLocations();
      const chosen =
        (targetId ? locs.find(l => l.id === targetId) : null) ??
        (streetTargetId ? locs.find(l => l.id === streetTargetId) : null) ??
        locs[0];
      a.scene.setPreset("iso");
      if (chosen) {
        streetTargetId = chosen.id;
        a.scene.focusAt(chosen.pos[0], chosen.pos[1]);
      } else if (a.scene.world.incidentFocus) {
        a.scene.focusAt(a.scene.world.incidentFocus[0], a.scene.world.incidentFocus[1]);
      }
      a.scene.setZoom(8.5);
    }
    renderTopbar();
    renderFrame();
  }

  function setCompareMode(next: CompareMode) {
    trackRev += 1;
    compareMode = next;
    const secondaryData =
      next === "starter"
        ? tracks.starter ?? null
        : next === "twin"
          ? tracks.twin ?? null
          : next === "custom"
            ? tracks.custom ?? null
            : null;
    if (!secondaryData) {
      compareMode = "solo";
      if (b) {
        b.scene.dispose();
        paneB.querySelector("canvas")?.remove();
        b = null;
      }
      paneB.classList.add("hidden");
      labelB.classList.add("hidden");
    } else {
      paneB.classList.remove("hidden");
      b = mountPane(paneB, secondaryData, b);
      if (a) {
        if (a.scene.isDusk()) b.scene.setDusk(true);
        b.scene.syncCameraState(a.scene.getCameraState());
      }
      const sB = secondaryData.header.scoreSummary;
      labelB.textContent = `${secondaryData.header.label} · ${secondaryData.header.disrupted ? "Disrupted" : "Ordinary"}${sB.cost !== undefined ? ` · ${sB.cost.toFixed(1)}s` : ""}`;
      labelB.classList.remove("hidden");
    }
    if (a) {
      const sA = a.data.header.scoreSummary;
      const sB = b?.data.header.scoreSummary;
      const pct = sA.cost !== undefined && sB?.cost ? ((sA.cost - sB.cost) / sB.cost) * 100 : null;
      const deltaTag = pct !== null ? ` (${pct <= 0 ? "" : "+"}${pct.toFixed(1)}%)` : "";
      labelA.textContent = `${a.data.header.label} · ${a.data.header.disrupted ? "Disrupted" : "Ordinary"}${sA.cost !== undefined ? ` · ${sA.cost.toFixed(1)}s${deltaTag}` : ""}`;
      a.scene.resize(paneA.clientWidth, paneA.clientHeight);
      if (b) b.scene.resize(paneB.clientWidth, paneB.clientHeight);
      events = extractTimelineEvents(a.data, b?.data ?? null);
    }
    renderTopbar();
    renderDock();
    renderFrame(true);
  }

  function renderTopbar() {
    const title = a ? a.data.header.label : "Replay lab";
    const sub = a
      ? `${a.data.header.disrupted ? "Disrupted" : "Ordinary"} · ${Object.keys(a.data.header.meta.specs).length} junctions`
      : "Load a .trpl recording to inspect";
    const dusk = a?.scene.isDusk() ?? false;
    const locs = streetLocations();
    const locOptions = locs
      .map(l => `<option value="${text(l.id)}" ${l.id === streetTargetId ? "selected" : ""}>${text(l.title)}</option>`)
      .join("");

    const starterBtnLabel =
      tracks.starter?.header.label && tracks.starter.header.label !== "Fixed signals"
        ? `vs ${tracks.starter.header.label}`
        : "vs Fixed";
    const customBtnLabel = tracks.custom?.header.label
      ? `vs ${tracks.custom.header.label}`
      : "vs Custom";

    topbar.className = "rl-top";
    topbar.innerHTML = `
      <div class="rl-brand">
        ${fromShift ? `<button type="button" id="rlBackShift" class="rl-file-btn" title="Return to operator console">${icon("back", 15)}<span>Console</span></button>` : ""}
        ${signal}<span><small>${text(sub)}</small><strong>${text(title)}</strong></span>
      </div>
      <div class="rl-seg" role="group" aria-label="Comparison track">
        <button type="button" data-mode="solo" title="Single replay view [1]" class="${compareMode === "solo" ? "active" : ""}">Single</button>
        ${tracks.starter || !fromShift ? `<button type="button" data-mode="starter" title="Compare against baseline [2]" class="${compareMode === "starter" ? "active" : ""}" ${tracks.starter ? "" : "disabled"}>${text(starterBtnLabel)}</button>` : ""}
        ${tracks.twin || !fromShift ? `<button type="button" data-mode="twin" title="Compare against alternate ordinary/disrupted evening [3]" class="${compareMode === "twin" ? "active" : ""}" ${tracks.twin ? "" : "disabled"}>vs Twin</button>` : ""}
        ${tracks.custom ? `<button type="button" data-mode="custom" title="Compare against custom replay" class="${compareMode === "custom" ? "active" : ""}">${text(customBtnLabel)}</button>` : ""}
      </div>
      <div class="rl-actions">
        <div class="rl-seg" role="group" aria-label="Camera angle">
          <button type="button" data-cam="top" title="Top-down overview [V cycles]" class="${cameraView === "top" ? "active" : ""}">Top</button>
          <button type="button" data-cam="iso" title="Isometric 3D view [V cycles]" class="${cameraView === "iso" ? "active" : ""}">Iso</button>
          <button type="button" data-cam="street" title="Street-level close-up [V cycles]" class="${cameraView === "street" ? "active" : ""}">Street</button>
        </div>
        ${cameraView === "street" && locs.length ? `<select id="rlLocSel" class="rl-select" aria-label="Street location">${locOptions}</select>` : ""}
        <button type="button" id="rlThemeBtn" class="rl-icon-btn" title="${dusk ? "Switch to daylight" : "Switch to dusk"}" aria-label="Toggle lighting">${icon(dusk ? "sun" : "moon", 18)}</button>
        <label class="rl-file-btn" title="Open primary .trpl">${icon("folder", 16)}<span>Open</span><input id="rlFileA" type="file" accept=".trpl" /></label>
        <label class="rl-file-btn" title="Compare second .trpl">${icon("compare", 16)}<span>Compare</span><input id="rlFileB" type="file" accept=".trpl" /></label>
      </div>
    `;

    topbar.querySelector("#rlBackShift")?.addEventListener("click", () => {
      location.assign("/?mode=tmc");
    });
    topbar.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach(btn => {
      btn.addEventListener("click", () => setCompareMode(btn.dataset.mode as CompareMode));
    });
    topbar.querySelectorAll<HTMLButtonElement>("[data-cam]").forEach(btn => {
      btn.addEventListener("click", () => applyCameraView(btn.dataset.cam as CameraView));
    });
    topbar.querySelector<HTMLSelectElement>("#rlLocSel")?.addEventListener("change", ev => {
      applyCameraView("street", (ev.target as HTMLSelectElement).value);
    });
    topbar.querySelector("#rlThemeBtn")?.addEventListener("click", () => {
      if (!a) return;
      const next = !a.scene.isDusk();
      a.scene.setDusk(next);
      b?.scene.setDusk(next);
      renderTopbar();
      renderFrame();
    });
    topbar.querySelector<HTMLInputElement>("#rlFileA")?.addEventListener("change", async ev => {
      const input = ev.target as HTMLInputElement;
      const f = input.files?.[0];
      if (f) await loadLocalFile(f, "primary");
      input.value = "";
    });
    topbar.querySelector<HTMLInputElement>("#rlFileB")?.addEventListener("change", async ev => {
      const input = ev.target as HTMLInputElement;
      const f = input.files?.[0];
      if (f) await loadLocalFile(f, "custom");
      input.value = "";
    });
  }

  function renderDock() {
    const marksHtml = events
      .map(ev => {
        const pct = Math.max(0, Math.min(100, (ev.sec / 1680) * 100));
        return `<span class="t-mark" style="left:${pct}%;background:${ev.color}" title="${text(ev.label)} (${formatClock(ev.sec)})"></span>`;
      })
      .join("");
    dock.className = "rl-dock";
    dock.innerHTML = `
      <div class="rl-dock-group">
        <button id="rlPlay" type="button" class="rl-cta" aria-label="${playing ? "Pause" : "Play"}">${icon(playing ? "pause" : "play", 18)}</button>
        <button id="rlBack30" type="button" title="Back 30 s">-30s</button>
        <button id="rlFwd30" type="button" title="Forward 30 s">+30s</button>
        <select id="rlSpeed" class="rl-select" aria-label="Playback speed">
          ${[0.5, 1, 2, 4, 8].map(v => `<option value="${v}" ${v === speed ? "selected" : ""}>${v}×</option>`).join("")}
        </select>
      </div>
      <div class="rl-scrubber">
        <input id="rlScrub" type="range" min="1" max="1680" step="0.2" value="${simTime}" aria-label="Simulation timeline" />
        <div class="timeline-markers">${marksHtml}</div>
      </div>
      <div class="rl-dock-group">
        <span id="rlClock" class="rl-clock">${formatClock(simTime)} / 28:00</span>
        <button id="rlPrevEv" type="button" title="Previous key moment ([)" aria-label="Previous key moment" ${events.length ? "" : "disabled"}>${icon("prev", 16)}</button>
        <button id="rlNextEv" type="button" title="Next key moment (])" aria-label="Next key moment" ${events.length ? "" : "disabled"}>${icon("arrow", 16)}</button>
      </div>
    `;
    dock.querySelector("#rlPlay")?.addEventListener("click", togglePlay);
    dock.querySelector("#rlBack30")?.addEventListener("click", () => { simTime = Math.max(1, simTime - 30); renderFrame(); });
    dock.querySelector("#rlFwd30")?.addEventListener("click", () => { simTime = Math.min(1680, simTime + 30); renderFrame(); });
    dock.querySelector<HTMLSelectElement>("#rlSpeed")?.addEventListener("change", ev => {
      speed = Number((ev.target as HTMLSelectElement).value);
    });
    dock.querySelector<HTMLInputElement>("#rlScrub")?.addEventListener("input", ev => {
      playing = false;
      simTime = Number((ev.target as HTMLInputElement).value);
      updatePlayIcon();
      renderFrame();
    });
    dock.querySelector("#rlPrevEv")?.addEventListener("click", () => jumpRelativeEvent(-1));
    dock.querySelector("#rlNextEv")?.addEventListener("click", () => jumpRelativeEvent(1));
  }

  function updatePlayIcon() {
    const btn = dock.querySelector("#rlPlay");
    if (btn) {
      btn.innerHTML = icon(playing ? "pause" : "play", 18);
      btn.setAttribute("aria-label", playing ? "Pause" : "Play");
    }
  }

  function togglePlay() {
    playing = !playing;
    if (playing && simTime >= 1680) simTime = 1;
    updatePlayIcon();
  }

  function jumpRelativeEvent(dir: -1 | 1) {
    if (!events.length) return;
    const target =
      dir > 0
        ? events.find(e => e.sec > simTime + 1) ?? events[0]!
        : [...events].reverse().find(e => e.sec < simTime - 1) ?? events[events.length - 1]!;
    jumpToEvent(target.sec, target.target);
  }

  function jumpToEvent(sec: number, target?: string) {
    playing = false;
    simTime = Math.max(1, Math.min(1680, sec));
    if (target && a?.data.header.meta.specs[target]) {
      selectedJid = target;
    } else if (target && cameraView === "street") {
      streetTargetId = target;
      updatePlayIcon();
      applyCameraView("street", target);
      return;
    }
    updatePlayIcon();
    renderFrame(true);
  }

  function updateOverlay() {
    overlay.innerHTML = "";
    if (!a) return;
    const rect = paneA.getBoundingClientRect();
    const d = diagAt(a.data, simTime);
    const db = b ? diagAt(b.data, simTime) : undefined;
    const localTargets = Object.entries(a.scene.world.junctionCenters)
      .map(([jid, [x, z]]) => {
        const [sx, sy] = a!.scene.projectToScreen(x, z, 0.35);
        return { id: jid, x: sx, y: sy };
      })
      .filter(t => t.x >= 20 && t.x <= rect.width - 20 && t.y >= 20 && t.y <= rect.height - 20);
    const placed = spread(localTargets, rect.width, rect.height);

    for (const pt of placed) {
      const jid = pt.id;
      const name = a.labels.names[jid] ?? jid;
      const sigA = d?.signals[jid];
      const sigB = db?.signals[jid];
      const diverged = sigA && sigB && sigA[2] !== sigB[2];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `hitbox rl-junc${selectedJid === jid ? " selected" : ""}${diverged ? " diverged" : ""}`;
      btn.dataset.kind = "junction";
      btn.dataset.target = jid;
      btn.style.left = `${rect.left + pt.x}px`;
      btn.style.top = `${rect.top + pt.y}px`;
      btn.title = `Inspect junction ${name} (${jid})`;
      btn.setAttribute("aria-label", `Inspect junction ${name}`);
      btn.innerHTML = `<span class="rl-jtag">${text(name)}</span>`;
      btn.addEventListener("click", () => {
        selectedJid = selectedJid === jid ? null : jid;
        renderFrame();
      });
      overlay.appendChild(btn);
    }

    if (d) {
      for (const [eid, ppl] of Object.entries(d.outside)) {
        const pos = a.scene.world.edgeCenters[eid];
        if (!pos || ppl <= 0) continue;
        const [sx, sy] = a.scene.projectToScreen(pos[0], pos[1], 0.25);
        const px = rect.left + sx;
        const py = rect.top + sy;
        if (px < rect.left + 16 || px > rect.right - 16 || py < rect.top + 16 || py > rect.bottom - 16) continue;
        const badge = document.createElement("span");
        badge.className = "badge outside";
        badge.style.position = "absolute";
        badge.style.transform = "translate(-50%,-50%)";
        badge.style.left = `${px}px`;
        badge.style.top = `${py}px`;
        badge.textContent = `OUT ${ppl}`;
        overlay.appendChild(badge);
      }
    }
  }

  let lastUiKey = "";
  let trackRev = 0;

  function renderFrame(forceUi = false) {
    if (!a) return;
    const da = diagAt(a.data, simTime);
    if (da) {
      a.scene.world.updateSignals(da.signals, simTime);
      a.scene.world.updateHeat(cameraView === "street" ? {} : da.links);
    }
    a.scene.world.updateIncidents(a.data.header.incidentEvents, simTime);
    const posesA = sampleFrames(a.data.frames, simTime, a.arcs);
    a.scene.fleet.update(posesA, simTime);
    a.scene.render();

    let db: DiagFrame | undefined;
    if (b) {
      b.scene.syncCameraState(a.scene.getCameraState());
      db = diagAt(b.data, simTime);
      if (db) {
        b.scene.world.updateSignals(db.signals, simTime);
        b.scene.world.updateHeat(cameraView === "street" ? {} : db.links);
      }
      b.scene.world.updateIncidents(b.data.header.incidentEvents, simTime);
      b.scene.fleet.update(sampleFrames(b.data.frames, simTime, b.arcs), simTime);
      b.scene.render();
    }

    const clockEl = dock.querySelector("#rlClock");
    if (clockEl) clockEl.textContent = `${formatClock(simTime)} / 28:00`;
    const scrubEl = dock.querySelector<HTMLInputElement>("#rlScrub");
    if (scrubEl) scrubEl.value = String(simTime);

    const cam = a.scene.getCameraState();
    const uiKey = [
      trackRev,
      da?.t ?? -1,
      selectedJid ?? "",
      compareMode,
      cameraView,
      a.scene.isDusk() ? 1 : 0,
      cam.zoom.toFixed(3),
      cam.panX.toFixed(1),
      cam.panZ.toFixed(1),
      cam.preset,
      paneA.clientWidth,
      paneA.clientHeight,
    ].join("|");
    if (forceUi || uiKey !== lastUiKey) {
      lastUiKey = uiKey;
      updateOverlay();
      if (selectedJid) {
        renderInspectorRail(
          drawer,
          selectedJid,
          a.data,
          b?.data ?? null,
          da,
          db,
          a.labels,
          () => { selectedJid = null; renderFrame(true); },
          jid => { applyCameraView("street", jid); },
        );
      } else {
        renderOverviewRail(
          drawer,
          a.data,
          b?.data ?? null,
          da,
          db,
          a.labels,
          events,
          simTime,
          (sec, target) => jumpToEvent(sec, target),
        );
      }
    }

    (window as unknown as Record<string, unknown>).__VIEWER_DEBUG__ = {
      mode: "replay",
      simTimeSec: simTime,
      drawCalls: a.scene.drawCalls(),
      drawCallsB: b ? b.scene.drawCalls() : 0,
      activeVehicles: posesA.length,
      preset: a.scene.getCameraState().preset,
      cameraView,
      compareMode,
      dusk: a.scene.isDusk(),
      selectedJid,
      eventCount: events.length,
      tracks: Object.keys(tracks),
      scoreSummary: a.data.header.scoreSummary,
      compareSummary: b ? b.data.header.scoreSummary : null,
    };
  }

  function loop(nowMs: number) {
    if (playing) {
      if (lastWallMs > 0) {
        const dt = Math.min(0.1, (nowMs - lastWallMs) / 1000);
        simTime = Math.min(1680, simTime + dt * speed);
        if (simTime >= 1680) {
          playing = false;
          updatePlayIcon();
        }
      }
      lastWallMs = nowMs;
      renderFrame();
    } else {
      lastWallMs = 0;
    }
    requestAnimationFrame(loop);
  }

  async function fetchReplay(url: string): Promise<ReplayData> {
    const resp = await fetch(url, { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ${url}`);
    return playable(decodeReplayBytes(await resp.arrayBuffer()));
  }

  async function loadLocalFile(file: File, slot: "primary" | "custom") {
    try {
      const data = playable(decodeReplayBytes(await file.arrayBuffer()));
      trackRev += 1;
      if (slot === "primary" || !a) {
        tracks.primary = data;
        const primaryDist = data.header.district;
        for (const key of ["starter", "twin", "custom"] as const) {
          const sec = tracks[key];
          if (sec && primaryDist && sec.header.district && sec.header.district !== primaryDist) {
            delete tracks[key];
          }
        }
        a = mountPane(paneA, data, a);
        selectedJid = null;
        setCompareMode(compareMode !== "solo" && tracks[compareMode] ? compareMode : "solo");
        applyCameraView(cameraView);
        showToast(`Loaded ${file.name}`);
      } else {
        tracks.custom = data;
        setCompareMode("custom");
        showToast(`Comparing against ${file.name}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Could not open replay file", true);
    }
  }

  // Pan & zoom synced across both viewports
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  for (const pane of [paneA, paneB]) {
    pane.addEventListener("wheel", ev => {
      if (!a) return;
      ev.preventDefault();
      a.scene.zoomBy(ev.deltaY < 0 ? 1.14 : 0.88);
      renderFrame();
    }, { passive: false });
    pane.addEventListener("pointerdown", ev => {
      if (ev.button !== 0 || (ev.target as HTMLElement).closest(".hitbox")) return;
      dragging = true;
      lastX = ev.clientX;
      lastY = ev.clientY;
    });
  }
  window.addEventListener("pointermove", ev => {
    if (!dragging || !a) return;
    const scale = (a.scene.camera.right - a.scene.camera.left) / Math.max(1, paneA.clientWidth);
    const dx = (ev.clientX - lastX) * scale;
    const dy = (ev.clientY - lastY) * scale;
    lastX = ev.clientX;
    lastY = ev.clientY;
    const cam = a.scene.getCameraState();
    const elev = ((cam.preset === "top" ? 64 : 42) * Math.PI) / 180;
    const azim = ((cam.preset === "top" ? 0 : 45) * Math.PI) / 180;
    const sinElev = Math.max(0.25, Math.sin(elev));
    const cosAz = Math.cos(azim);
    const sinAz = Math.sin(azim);
    const worldDx = -(dx * cosAz + (dy / sinElev) * sinAz);
    const worldDz = -(-dx * sinAz + (dy / sinElev) * cosAz);
    a.scene.panBy(worldDx, worldDz);
    renderFrame();
  });
  window.addEventListener("pointerup", () => { dragging = false; });

  // Drag-and-drop .trpl files onto the viewport
  window.addEventListener("dragover", ev => { ev.preventDefault(); });
  window.addEventListener("drop", async ev => {
    ev.preventDefault();
    const dropped = [...(ev.dataTransfer?.files ?? [])];
    const files = dropped.filter(f => f.name.endsWith(".trpl"));
    if (dropped.length && !files.length) {
      showToast("Drop a .trpl replay file (use Open or Compare in the top bar).", true);
      return;
    }
    if (files[0]) await loadLocalFile(files[0], a ? "custom" : "primary");
    if (files[1]) await loadLocalFile(files[1], "custom");
  });

  // Keyboard shortcuts
  window.addEventListener("keydown", ev => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLSelectElement) return;
    if (ev.key === " ") { ev.preventDefault(); togglePlay(); }
    else if (ev.key === "ArrowLeft") { playing = false; simTime = Math.max(1, simTime - 5); updatePlayIcon(); renderFrame(); }
    else if (ev.key === "ArrowRight") { playing = false; simTime = Math.min(1680, simTime + 5); updatePlayIcon(); renderFrame(); }
    else if (ev.key === "[") jumpRelativeEvent(-1);
    else if (ev.key === "]") jumpRelativeEvent(1);
    else if (ev.key === "1") setCompareMode("solo");
    else if (ev.key === "2" && tracks.starter) setCompareMode("starter");
    else if (ev.key === "3" && tracks.twin) setCompareMode("twin");
    else if (ev.key.toLowerCase() === "v") {
      applyCameraView(cameraView === "top" ? "iso" : cameraView === "iso" ? "street" : "top");
    } else if (ev.key.toLowerCase() === "d" && a) {
      const next = !a.scene.isDusk();
      a.scene.setDusk(next);
      b?.scene.setDusk(next);
      renderTopbar();
      renderFrame();
    } else if (ev.key === "Escape" && selectedJid) {
      selectedJid = null;
      renderFrame();
    }
  });

  window.addEventListener("resize", () => {
    a?.scene.resize(paneA.clientWidth, paneA.clientHeight);
    b?.scene.resize(paneB.clientWidth, paneB.clientHeight);
    renderFrame();
  });

  renderTopbar();
  renderDock();

  if (!urlA) {
    drawer.innerHTML = `<div class="rl-section">
      <div class="rl-section-head"><span>Replay Lab</span><small>No file loaded</small></div>
      <p style="margin:8px 0;color:#cbd5e1;font-size:13px;line-height:1.45">
        Click <b>Open</b> in the top bar or drag and drop a <code>.trpl</code> traffic recording anywhere on this window to inspect it.
      </p>
    </div>`;
    drawer.classList.remove("hidden");
  }

  if (urlA) {
    void (async () => {
      try {
        const primary = await fetchReplay(urlA);
        tracks.primary = primary;
        a = mountPane(paneA, primary, a);
        const sA = primary.header.scoreSummary;
        labelA.textContent = `${primary.header.label} · ${primary.header.disrupted ? "Disrupted" : "Ordinary"}${sA.cost !== undefined ? ` · ${sA.cost.toFixed(1)}s` : ""}`;
        labelA.classList.remove("hidden");

        // Load companion tracks concurrently
        const secondaryLoads: Array<Promise<void>> = [];
        if (urlStarter) secondaryLoads.push(fetchReplay(urlStarter).then(d => { tracks.starter = d; }));
        if (urlTwin) secondaryLoads.push(fetchReplay(urlTwin).then(d => { tracks.twin = d; }));
        if (urlCompare) secondaryLoads.push(fetchReplay(urlCompare).then(d => { tracks.custom = d; }));
        await Promise.all(secondaryLoads);

        if (initTheme === "dusk") a.scene.setDusk(true);
        const defaultMode: CompareMode =
          initModeParam && (initModeParam === "solo" || tracks[initModeParam])
            ? initModeParam
            : tracks.custom
              ? "custom"
              : tracks.starter
                ? "starter"
                : tracks.twin
                  ? "twin"
                  : "solo";
        setCompareMode(defaultMode);

        if (initFocus === "incident" && a.scene.world.incidentFocus) {
          cameraView = initZoom && Number(initZoom) >= 6 ? "street" : "iso";
          a.scene.setPreset("iso");
          a.scene.focusAt(a.scene.world.incidentFocus[0], a.scene.world.incidentFocus[1]);
          a.scene.setZoom(initZoom ? Number(initZoom) : 8.5);
        } else {
          applyCameraView(cameraView);
          if (initZoom) a.scene.setZoom(Number(initZoom));
        }
        if (initPanX || initPanZ) {
          a.scene.panBy(Number(initPanX ?? "0"), Number(initPanZ ?? "0"));
        }
        if (initInspect && a.data.header.meta.specs[initInspect]) {
          selectedJid = initInspect;
        }
        renderTopbar();
        renderDock();
        renderFrame();
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Failed to load replay", true);
      }
    })();
  }

  requestAnimationFrame(loop);
}
