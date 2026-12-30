import type { NetPolyline, PoseFrame, VehiclePose } from "./replay.js";

export interface InterpolatedPose {
  id: number;
  classByte: number;
  xThree: number;
  zThree: number;
  yawRad: number; // Three.js rotation.y where local +Z points South (-Y_sumo) or aligned with -sin(theta), cos(theta)
  thetaDeg: number;
  speedMps: number;
  braking: boolean;
}

/** Shortest-arc angular interpolation (degrees CW from +Y_north). */
export function slerpDeg(a: number, b: number, u: number): number {
  const delta = (((b - a + 540) % 360) + 360) % 360 - 180;
  return (((a + delta * u) % 360) + 360) % 360;
}

/** Unified brake-light rule per VISUAL_SPEC.md §4.3. */
export function isBraking(speed: number, v0: number, v1: number): boolean {
  return speed < 1.0 || v1 - v0 < -0.8;
}

/** Project (x, y) onto the closest point on a polyline if within maxDistM. */
export function clampToPolyline(
  x: number,
  y: number,
  points: ReadonlyArray<readonly [number, number]>,
  maxDistM = 2.8,
): [number, number] {
  let bestX = x;
  let bestY = y;
  let bestD2 = maxDistM * maxDistM;
  for (let i = 0; i + 1 < points.length; i++) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const len2 = dx * dx + dy * dy;
    const t = len2 > 1e-6 ? Math.max(0, Math.min(1, ((x - p0[0]) * dx + (y - p0[1]) * dy) / len2)) : 0;
    const px = p0[0] + t * dx;
    const py = p0[1] + t * dy;
    const d2 = (x - px) * (x - px) + (y - py) * (y - py);
    if (d2 < bestD2) {
      bestD2 = d2;
      bestX = px;
      bestY = py;
    }
  }
  return [bestX, bestY];
}

export interface InternalArc {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  points: Array<[number, number]>;
}

export function buildInternalArcs(polylines: Record<string, NetPolyline>): InternalArc[] {
  const arcs: InternalArc[] = [];
  for (const lane of Object.values(polylines)) {
    if (!lane.internal || lane.points.length < 2) continue;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [px, py] of lane.points) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    arcs.push({ minX: minX - 3, maxX: maxX + 3, minY: minY - 3, maxY: maxY + 3, points: lane.points });
  }
  return arcs;
}

/** Cubic Hermite position interpolation clamped onto internal turn arcs when turning. */
export function interpolatePose(
  p0: VehiclePose,
  p1: VehiclePose | undefined,
  u: number,
  arcs: readonly InternalArc[] = [],
): InterpolatedPose {
  if (!p1 || u <= 0) {
    return toThree(p0.id, p0.classByte, p0.x, p0.y, p0.thetaDeg, p0.speedMps, p0.speedMps, p0.speedMps);
  }
  const t = Math.max(0, Math.min(1, u));
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;

  const r0 = (p0.thetaDeg * Math.PI) / 180;
  const r1 = (p1.thetaDeg * Math.PI) / 180;
  const vx0 = p0.speedMps * Math.sin(r0);
  const vy0 = p0.speedMps * Math.cos(r0);
  const vx1 = p1.speedMps * Math.sin(r1);
  const vy1 = p1.speedMps * Math.cos(r1);

  let x = h00 * p0.x + h10 * vx0 + h01 * p1.x + h11 * vx1;
  let y = h00 * p0.y + h10 * vy0 + h01 * p1.y + h11 * vy1;

  // Project curved turning motion onto embedded net.xml internal arcs to prevent corner-cutting.
  const turnAmt = Math.abs((((p1.thetaDeg - p0.thetaDeg + 540) % 360) + 360) % 360 - 180);
  if (turnAmt > 4 && arcs.length > 0) {
    let bestD2 = Infinity;
    let bx = x;
    let by = y;
    for (const arc of arcs) {
      if (x < arc.minX || x > arc.maxX || y < arc.minY || y > arc.maxY) continue;
      const [cx, cy] = clampToPolyline(x, y, arc.points, 3.0);
      const d2 = (cx - x) * (cx - x) + (cy - y) * (cy - y);
      if (d2 < bestD2 && (cx !== x || cy !== y)) {
        bestD2 = d2;
        bx = cx;
        by = cy;
      }
    }
    if (bestD2 < 9.0) {
      x = bx;
      y = by;
    }
  }

  const theta = slerpDeg(p0.thetaDeg, p1.thetaDeg, t);
  const speed = p0.speedMps + (p1.speedMps - p0.speedMps) * t;
  return toThree(p0.id, p0.classByte, x, y, theta, speed, p0.speedMps, p1.speedMps);
}

function toThree(
  id: number,
  classByte: number,
  xSumo: number,
  ySumo: number,
  thetaDeg: number,
  speed: number,
  v0: number,
  v1: number,
): InterpolatedPose {
  // SPEC Appendix A.4: X_three = x_sumo, Z_three = -y_sumo.
  // Local vehicle forward is -Z (heading north when yaw = 0). CW rotation about +Y is -theta.
  const yawRad = -(thetaDeg * Math.PI) / 180;
  return {
    id,
    classByte,
    xThree: xSumo,
    zThree: -ySumo,
    yawRad,
    thetaDeg,
    speedMps: speed,
    braking: isBraking(speed, v0, v1),
  };
}

export function sampleFrames(
  frames: readonly PoseFrame[],
  simTimeSec: number,
  arcs: readonly InternalArc[],
): InterpolatedPose[] {
  if (frames.length === 0) return [];
  if (simTimeSec <= frames[0]!.simSec) {
    return frames[0]!.vehicles.map(v => interpolatePose(v, undefined, 0, arcs));
  }
  const last = frames[frames.length - 1]!;
  if (simTimeSec >= last.simSec) {
    return last.vehicles.map(v => interpolatePose(v, undefined, 0, arcs));
  }
  // Direct index lookup (1 Hz starting at t=1) with binary-search fallback.
  let idx = Math.max(0, Math.min(frames.length - 2, Math.floor(simTimeSec - frames[0]!.simSec)));
  while (idx > 0 && frames[idx]!.simSec > simTimeSec) idx--;
  while (idx < frames.length - 2 && frames[idx + 1]!.simSec < simTimeSec) idx++;
  const f0 = frames[idx]!;
  const f1 = frames[idx + 1]!;
  const span = Math.max(1e-6, f1.simSec - f0.simSec);
  const u = (simTimeSec - f0.simSec) / span;
  const out: InterpolatedPose[] = [];
  for (const p0 of f0.vehicles) {
    out.push(interpolatePose(p0, f1.byId.get(p0.id), u, arcs));
  }
  return out;
}
