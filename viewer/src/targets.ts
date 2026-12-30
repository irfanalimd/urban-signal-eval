import type { NetMeta } from "./replay.js";

type Point = [number, number];
export type Road = { from?: string; to?: string; bearing: number };
export type LabelMap = { roads: Record<string, Road>; names: Record<string, string> };

export function gridLabels(meta: NetMeta, centers: Record<string, Point>): LabelMap {
  const names: Record<string, string> = {};
  const roads: Record<string, Road> = {};
  const points = Object.values(centers);
  const ranks = (k: number) => [...new Set(points.map((p) => Math.round(p[k]!)))].sort((a, b) => a - b);
  const cols = ranks(0),
    rows = ranks(1);
  for (const [id, [x, z]] of Object.entries(centers)) {
    names[id] =
      String.fromCharCode(65 + cols.indexOf(Math.round(x))) + (1 + rows.indexOf(Math.round(z)));
    meta.specs[id]!.in.forEach((key, bearing) => {
      roads[key] = { ...roads[key], to: id, bearing };
    });
    meta.specs[id]!.out.forEach((key, bearing) => {
      roads[key] = { ...roads[key], from: id, bearing };
    });
  }
  return { names, roads };
}

export function roadName(labels: LabelMap, eid: string) {
  const road = labels.roads[eid];
  if (!road) return "Internal turn";
  const { from, to, bearing } = road;
  const a = from ? labels.names[from] : ["West", "South", "East", "North"][bearing];
  const b = to ? labels.names[to] : ["East", "North", "West", "South"][bearing];
  return a + " → " + b;
}

export interface Target {
  id: string;
  x: number;
  y: number;
}

/**
 * Separate full 44 px pointer surfaces, not just their painted arrows. Each
 * direction sits on its own side of the road. Resolve collisions against
 * already placed boxes by testing their boundaries before moving farther.
 * The nearest available intersection of those boundaries minimizes movement.
 */
export function spread(targets: Target[], width: number, height: number): Target[] {
  const cell = 45;
  const radius = 23;
  const safe = (v: number, max: number) => Math.max(radius, Math.min(max - radius, Math.round(v)));
  const placed: Target[] = [];
  const overlaps = (x: number, y: number) =>
    placed.some((t) => Math.abs(x - t.x) < cell && Math.abs(y - t.y) < cell);
  for (const t of targets) {
    let x = safe(t.x, width),
      y = safe(t.y, height);
    if (overlaps(x, y)) {
      const xs = new Set([x, radius, width - radius]);
      const ys = new Set([y, radius, height - radius]);
      for (const other of placed) {
        xs.add(safe(other.x - cell, width));
        xs.add(safe(other.x + cell, width));
        ys.add(safe(other.y - cell, height));
        ys.add(safe(other.y + cell, height));
      }
      let best = Infinity;
      for (const u of xs)
        for (const v of ys) {
          const d = (u - t.x) ** 2 + (v - t.y) ** 2;
          if (d < best && !overlaps(u, v)) {
            x = u;
            y = v;
            best = d;
          }
        }
    }
    placed.push({ id: t.id, x, y });
  }
  return placed;
}

export function gateTargets(labels: LabelMap, project: (id: string) => Point): Target[] {
  const targets: Target[] = [];
  for (const [id, road] of Object.entries(labels.roads)) {
    if (!road.from || !road.to) continue;
    const [ax, ay] = project(road.from);
    const [bx, by] = project(road.to);
    const length = Math.hypot(bx - ax, by - ay);
    if (!length) continue;
    // A north-up screen has y increasing southward. Keep the right-hand side.
    targets.push({
      id,
      x: (ax + bx) / 2 - (23 * (by - ay)) / length,
      y: (ay + by) / 2 + (23 * (bx - ax)) / length,
    });
  }
  return targets;
}
