import type { DioramaScene } from "./scene.js";
import type { DiagFrame, IncidentEvent, NetMeta, NetPolyline, PoseFrame } from "./replay.js";
import { sampleFrames, buildInternalArcs } from "./interp.js";
import { icon, formatClock, text, signal } from "./instruments.js";
import { roadName, type LabelMap } from "./targets.js";

export interface Clip {
  start: number;
  end: number;
  frames: { t: number; vehicles: [number, number, number, number, number, number][] }[];
  decisions: Pick<DiagFrame, "t" | "signals">[];
  incidents: Omit<IncidentEvent, "capSpeed">[];
}

export function unpackCamera(clip: Clip): PoseFrame[] {
  return clip.frames.map((f) => {
    const vehicles = f.vehicles.map(([id, classByte, x, y, thetaDeg, speedMps]) => ({
      id,
      classByte,
      x,
      y,
      thetaDeg,
      speedMps,
    }));
    return { simSec: f.t, vehicles, byId: new Map(vehicles.map((v) => [v.id, v])) };
  });
}

type Props = {
  div: HTMLElement;
  scene: DioramaScene;
  labels: LabelMap;
  geom: { meta: NetMeta; netPolylines: Record<string, NetPolyline> };
  clip: Clip;
  focus?: string;
  dusk: boolean;
  district: string;
  finish: () => void;
};

/** A short, fully observed history. No calls to the simulator while it plays. */
export function openCamera({ div, scene, clip, labels, geom, focus, finish, district, dusk }: Props) {
  const original = scene.getCameraState();
  const frames = unpackCamera(clip);
  const arcs = buildInternalArcs(geom.netPolylines);
  const locations = [
    ...Object.entries(scene.world.junctionCenters)
      .sort(([a], [b]) => labels.names[a]!.localeCompare(labels.names[b]!))
      .map(([id, pos]) => ({ id, pos, title: "Junction " + labels.names[id] })),
    ...Object.entries(scene.world.edgeCenters)
      .filter(
        ([id]) =>
          clip.incidents.some((inc) => inc.target === id || inc.target.startsWith(id + "_")) ||
          id === focus,
      )
      .map(([id, pos]) => ({ id, pos, title: roadName(labels, id) })),
  ];
  let index = Math.max(
    0,
    locations.findIndex((loc) => loc.id === focus),
  );
  let t = clip.start,
    playing = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  let speed = 2,
    handle = 0,
    previous = 0;
  const layer = document.createElement("section");
  layer.className = "junction-camera";
  layer.innerHTML = `<div class="shift-top">
      <div class="shift-brand">${signal}<span><small>${text(district)}</small><strong>Street replay</strong></span></div>
      <div class="cam-picker"><button data-camera="prev" aria-label="Previous location">${icon("prev", 17)}</button>
      <select class="locations" aria-label="Replay location">${locations.map((l, i) => `<option value="${i}">${text(l.title)}</option>`).join("")}</select>
      <button data-camera="next" aria-label="Next location">${icon("arrow", 17)}</button></div>
      <div class="shift-actions"><button data-camera="close" class="cta">${icon("map", 17)} <span>Back to shift</span></button></div>
    </div>
    <div class="cam-info"><span>Last ${clip.end - clip.start} seconds</span> · Decision paused at ${formatClock(clip.end)}</div>
    <div class="cam-dock">
      <button data-camera="play" class="cta"></button>
      <b class="elapsed"></b>
      <input aria-label="Replay time" type="range" min="${clip.start}" max="${clip.end}" step=".1" value="${clip.start}">
      <span>${formatClock(clip.end)}</span>
      <button data-camera="speed" title="Cycle playback speed" aria-label="Playback speed">2×</button>
      <button data-camera="view" title="Toggle overhead view" aria-label="Toggle overhead view">${icon("layers")}</button>
      <button data-camera="light" title="Change lighting" aria-label="Change lighting">${icon(dusk ? "sun" : "moon")}</button>
    </div>`;
  document.body.append(layer);
  document.body.classList.add("watching-street");
  const selector = layer.querySelector<HTMLSelectElement>(".locations")!;
  const scrub = layer.querySelector<HTMLInputElement>("input")!;
  const clock = layer.querySelector<HTMLElement>(".elapsed")!;
  const toggle = layer.querySelector<HTMLButtonElement>('[data-camera="play"]')!;
  let iso = true,
    night = dusk;
  const events = clip.incidents.map((e) => ({ ...e, capSpeed: 0 })) as IncidentEvent[];
  const cameraDebug = { from: clip.start, until: clip.end, time: t, playing, site: "" };
  (window as unknown as Record<string, unknown>).__CAMERA__ = cameraDebug;

  function draw() {
    const signal =
      clip.decisions[Math.min(clip.decisions.length - 1, Math.floor((t - clip.start) / 5))]!;
    scene.world.updateSignals(signal.signals, t);
    scene.world.updateIncidents(events, t);
    scene.fleet.update(sampleFrames(frames, t, arcs), t);
    scene.render();
    scrub.value = String(t);
    clock.textContent = formatClock(t);
    Object.assign(cameraDebug, { time: t, playing, site: locations[index]!.id });
  }
  function setLocation(i: number) {
    index = (i + locations.length) % locations.length;
    const location = locations[index]!;
    selector.value = String(index);
    scene.setPreset(iso ? "iso" : "top");
    scene.focusAt(...location.pos);
    scene.setZoom(iso ? 9.5 : 8);
    draw();
  }
  function label() {
    toggle.innerHTML = icon(playing ? "pause" : "play", 21);
    toggle.setAttribute("aria-label", playing ? "Pause street replay" : "Play street replay");
    cameraDebug.playing = playing;
  }
  function animate(now: number) {
    if (!playing) return;
    if (previous) t = Math.min(clip.end, t + Math.min(0.3, (now - previous) / 1000) * speed);
    previous = now;
    draw();
    if (t >= clip.end) {
      playing = false;
      label();
    } else handle = requestAnimationFrame(animate);
  }
  function play(on: boolean) {
    cancelAnimationFrame(handle);
    playing = on;
    previous = 0;
    if (on) {
      if (t >= clip.end) t = clip.start;
      handle = requestAnimationFrame(animate);
    }
    label();
  }
  function resize() {
    scene.resize(div.clientWidth, div.clientHeight);
    draw();
  }
  function close() {
    play(false);
    document.body.classList.remove("watching-street");
    layer.remove();
    window.removeEventListener("keydown", keyboard, true);
    window.removeEventListener("resize", resize);
    delete (window as unknown as Record<string, unknown>).__CAMERA__;
    scene.syncCameraState(original);
    if (dusk !== night) scene.setDusk(dusk);
    finish();
  }
  function keyboard(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
      return;
    }
    if (e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement) return;
    if (e.key === " ") {
      e.preventDefault();
      play(!playing);
    }
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      play(false);
      t = Math.max(clip.start, Math.min(clip.end, t + (e.key === "ArrowLeft" ? -1 : 1)));
      draw();
    }
  }
  layer.addEventListener("click", (e) => {
    const btn = (e.target as Element).closest<HTMLButtonElement>("button");
    if (!btn) return;
    switch (btn.dataset.camera) {
      case "prev":
        setLocation(index - 1);
        break;
      case "next":
        setLocation(index + 1);
        break;
      case "play":
        play(!playing);
        break;
      case "close":
        close();
        break;
      case "view":
        iso = !iso;
        setLocation(index);
        break;
      case "light":
        night = !night;
        scene.setDusk(night);
        btn.innerHTML = icon(night ? "sun" : "moon");
        draw();
        break;
      case "speed":
        speed = speed === 4 ? 0.5 : speed * 2;
        btn.textContent = speed + "×";
        break;
    }
  });
  selector.addEventListener("change", () => setLocation(Number(selector.value)));
  scrub.addEventListener("input", () => {
    play(false);
    t = Number(scrub.value);
    draw();
  });
  window.addEventListener("keydown", keyboard, true);
  window.addEventListener("resize", resize);
  scene.world.updateHeat({});
  scene.resize(div.clientWidth, div.clientHeight);
  setLocation(index);
  play(playing);
}
