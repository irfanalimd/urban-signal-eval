// Shared line icons, built locally so the viewer can also ship as an offline file.
const glyphs = {
  arrow: "M4 12h16m-7-7 7 7-7 7",
  down: "m6 9 6 6 6-6",
  home: "M3 10 12 3l9 7v11H3zM9 21v-8h6v8",
  ew: "M2 12h20M7 7l-5 5 5 5m10-10 5 5-5 5",
  ns: "M12 2v20M7 7l5-5 5 5M7 17l5 5 5-5",
  gates: "M4 20v-9h3v9m-4 0h5M4 11V7l16-4 1 4-17 4m3-5 3 3m2-4 3 3m2-4 3 3",
  inspect: "M16 16l5 5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0M10.5 7.5v6m-3-3h6",
  info: "M12 8h.01M11 12h1v4h1m9-4a10 10 0 1 1-20 0 10 10 0 1 1 20 0",
  help: "M9 8a3 3 0 0 1 6 0c0 3-3 2.5-3 5m0 3h.01M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0",
  map: "m2 6 7-3 6 3 7-3v15l-7 3-6-3-7 3zm7-3v15m6-12v15",
  clock: "M12 7v5l3 2m7-2a10 10 0 1 1-20 0 10 10 0 1 1 20 0",
  sun: "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0",
  moon: "M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z",
  pause: "M9 5v14m6-14v14",
  play: "M6 4v16l13-8z",
  close: "M5 5l14 14M19 5 5 19",
  back: "M5 5v6h6M5 11a8 8 0 1 1 2 7",
  check: "M4 12l5 5L20 6",
  star: "m12 2 3.1 6.7L22 10l-5 4.8 1.1 6.9L12 18l-6.1 3.7L7 14.8 2 10l6.9-1.3Z",
  car: "M3 17v-6l3-6h12l3 6v6zm0-6h18m-15 3h2m8 0h2M5 17v2m14-2v2",
  ambulance:
    "M3 18V6h11v12M3 18h2m4 0h6m4 0h2v-5l-3-4h-4M6 11h5m-2.5-2.5v5M9 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0m10 0a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  bus: "M5 18V5Q5 3 7 3h10q2 0 2 2v13zm0-6h14M6 7h12M7 18v3m10-3v3M8 15h1m6 0h1",
  queue: "M4 8v8m5-8v8m5-8v8m3-4h6m-3-3 3 3-3 3",
  warning: "M12 3 1.5 21h21zM12 9v5m0 3h.01",
  save: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  compare: "M4 8h16l-4-4m4 12H4l4 4",
  compass: "m12 2 7 19-7-4-7 4zM12 2v15",
  layers: "m2 7 10-4 10 4-10 4zM2 12l10 4 10-4M2 17l10 4 10-4",
  turn: "m10 3-6 6 6 6M4 9h10q6 0 6 6v6",
  locate: "M12 2v4m0 12v4M2 12h4m12 0h4M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0",
  zoomin: "M5 12h14M12 5v14",
  zoomout: "M5 12h14",
  prev: "M20 12H4m7-7-7 7 7 7",
  expand: "M3 9V3h6m6 0h6v6m0 6v6h-6M3 15v6h6",
  folder: "M2 5h8l3 3h9v11H2z",
};
export type Icon = keyof typeof glyphs;
export function icon(name: Icon, size = 20): string {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${glyphs[name]}"/></svg>`;
}
export const signal = `<svg class="signal-mark" aria-hidden="true" viewBox="0 0 34 34" width="36" height="36"><rect width="34" height="34" rx="9" fill="currentColor"/><path stroke="#112522" stroke-width="3.6" d="M8 22 20 10M14 24 26 12"/><circle cx="9" cy="10" r="2.5" fill="#112522"/><circle cx="25" cy="24" r="2.5" fill="#112522"/></svg>`;

export function text(value: unknown) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
}

export function signed(value: number, precision = 1): string {
  const v = Math.abs(value).toFixed(precision);
  return (Number(v) === 0 ? "" : value > 0 ? "+" : "−") + v;
}
