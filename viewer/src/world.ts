import { architecturalDetails } from "./architecture.js";
import { landscape, nursery } from "./landscape.js";
import * as THREE from "three";
import { Masonry, Grounding, museumBase } from "./miniatures.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { IncidentEvent, NetMeta, NetPolyline } from "./replay.js";
import {
  makeAsphaltTextures,
  makeFacadeAtlas,
  makeLampPoolTexture,
  makeParkGrassTexture,
  makeRoofTextures,
  makeSidewalkTextures,
  makeSolarPanelTexture,
  makeStudioFloor,
  type FacadeStyle,
} from "./materials.js";

export interface ThemeTokens {
  ground: number;
  asphaltTint: number;
  sidewalkTint: number;
  marking: number;
  markingYellow: number;
  roofTint: number;
  parkTint: number;
  water: number;
  facadeTint: number;
  facadeEmissive: number;
  lampBulb: number;
  lampEmissive: number;
}

export const THEME_DAY: ThemeTokens = {
  ground: 0xffffff,
  asphaltTint: 0x828995,
  sidewalkTint: 0xebeef1,
  marking: 0xf8fafc,
  markingYellow: 0xf6b926,
  roofTint: 0xd8d2c6,
  parkTint: 0xd6dfd4,
  water: 0x1a6880,
  facadeTint: 0xffffff,
  facadeEmissive: 0.0,
  lampBulb: 0xcbd5e1,
  lampEmissive: 0.0,
};

export const THEME_DUSK: ThemeTokens = {
  ground: 0x23314c,
  asphaltTint: 0x8b97a4,
  sidewalkTint: 0x8290aa,
  marking: 0xe2e8f0,
  markingYellow: 0xfbbf24,
  roofTint: 0x8398b0,
  parkTint: 0x6e9b98,
  water: 0x2f7696,
  facadeTint: 0x7689a8,
  facadeEmissive: 0.86,
  lampBulb: 0xffe49e,
  lampEmissive: 2.5,
};

function norm(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = g.index ? g.toNonIndexed() : g.clone();
  if (!out.getAttribute("normal")) out.computeVertexNormals();
  if (!out.getAttribute("uv")) {
    const n = out.getAttribute("position").count;
    out.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(n * 2), 2));
  }
  return out;
}

function setVertexColor(geo: THREE.BufferGeometry, color: THREE.Color): THREE.BufferGeometry {
  const n = geo.getAttribute("position").count;
  const cols = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    cols[i * 3] = color.r;
    cols[i * 3 + 1] = color.g;
    cols[i * 3 + 2] = color.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(cols, 3));
  return geo;
}

function quadOnY(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  halfWidth: number,
  y: number,
  uScale = 0.08,
  vScale = 0.08,
): THREE.BufferGeometry {
  const dx = bx - ax;
  const dz = bz - az;
  const len = Math.hypot(dx, dz) || 1;
  const nx = (-dz / len) * halfWidth;
  const nz = (dx / len) * halfWidth;
  const verts = new Float32Array([
    ax + nx,
    y,
    az + nz,
    bx - nx,
    y,
    bz - nz,
    ax - nx,
    y,
    az - nz,
    ax + nx,
    y,
    az + nz,
    bx + nx,
    y,
    bz + nz,
    bx - nx,
    y,
    bz - nz,
  ]);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(verts, 3));
  g.computeVertexNormals();
  const u0 = ax * uScale;
  const v0 = az * vScale;
  const u1 = bx * uScale;
  const v1 = bz * vScale;
  const du = nx * uScale;
  const dv = nz * vScale;
  g.setAttribute(
    "uv",
    new THREE.BufferAttribute(
      new Float32Array([
        u0 + du,
        v0 + dv,
        u1 - du,
        v1 - dv,
        u0 - du,
        v0 - dv,
        u0 + du,
        v0 + dv,
        u1 + du,
        v1 + dv,
        u1 - du,
        v1 - dv,
      ]),
      2,
    ),
  );
  return g;
}

function flatRectOnY(
  cx: number,
  cz: number,
  w: number,
  d: number,
  y: number,
  tileM = 12,
): THREE.BufferGeometry {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const u = Math.max(0.25, w / tileM);
  const v = Math.max(0.25, d / tileM);
  const verts = new Float32Array([
    cx - hw,
    y,
    cz - hd,
    cx - hw,
    y,
    cz + hd,
    cx + hw,
    y,
    cz + hd,
    cx - hw,
    y,
    cz - hd,
    cx + hw,
    y,
    cz + hd,
    cx + hw,
    y,
    cz - hd,
  ]);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(verts, 3));
  g.computeVertexNormals();
  g.setAttribute(
    "uv",
    new THREE.BufferAttribute(new Float32Array([0, v, 0, 0, u, 0, 0, v, u, 0, u, v]), 2),
  );
  return g;
}

/** Build a 4-walled architectural box with world-scale snapped window UVs; roof routed separately. */
function addFacadeBox(
  wallBucket: THREE.BufferGeometry[],
  roofBucket: THREE.BufferGeometry[],
  px: number,
  pz: number,
  y0: number,
  w: number,
  h: number,
  d: number,
  tileU = 12,
  tileV = 11.5,
) {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const y1 = y0 + h;
  const uX = Math.max(1, Math.round(w / tileU));
  const uZ = Math.max(1, Math.round(d / tileU));
  const vH = Math.max(0.25, Math.round((h / tileV) * 4) / 4);

  const pos: number[] = [];
  const uv: number[] = [];
  const pushFace = (x0: number, z0: number, x1: number, z1: number, uRep: number) => {
    // Outward CCW winding when looking at exterior face
    pos.push(x0, y0, z0, x1, y0, z1, x1, y1, z1, x0, y0, z0, x1, y1, z1, x0, y1, z0);
    uv.push(0, 0, uRep, 0, uRep, vH, 0, 0, uRep, vH, 0, vH);
  };
  // +Z (South), -Z (North), +X (East), -X (West)
  pushFace(px - hw, pz + hd, px + hw, pz + hd, uX);
  pushFace(px + hw, pz - hd, px - hw, pz - hd, uX);
  pushFace(px + hw, pz + hd, px + hw, pz - hd, uZ);
  pushFace(px - hw, pz - hd, px - hw, pz + hd, uZ);

  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(uv), 2));
  g.computeVertexNormals();
  wallBucket.push(g);

  roofBucket.push(flatRectOnY(px, pz, w, d, y1, 10));
}

function edgeMidpointAndDir(polylines: Record<string, NetPolyline>, edgeId: string) {
  const l1 = polylines[`${edgeId}_1`];
  const l0 = polylines[`${edgeId}_0`];
  const lane = l1 ?? l0;
  if (!lane || lane.points.length < 2) return null;
  const a = lane.points[0]!;
  const b = lane.points[lane.points.length - 1]!;
  return {
    ax: a[0],
    az: -a[1],
    bx: b[0],
    bz: -b[1],
    mx: (a[0] + b[0]) * 0.5,
    mz: -(a[1] + b[1]) * 0.5,
    len: Math.hypot(b[0] - a[0], b[1] - a[1]),
  };
}

function laneEndGeometry(polylines: Record<string, NetPolyline>, laneId: string) {
  const lane = polylines[laneId];
  if (!lane || lane.points.length < 2) return null;
  const a = lane.points[0]!;
  const b = lane.points[lane.points.length - 1]!;
  const dx = b[0] - a[0];
  const dz = -(b[1] - a[1]);
  const len = Math.hypot(dx, dz) || 1;
  return {
    ax: a[0],
    az: -a[1],
    bx: b[0],
    bz: -b[1],
    dx: dx / len,
    dz: dz / len,
    len,
    width: lane.width,
  };
}

function paintArrow(
  parts: THREE.BufferGeometry[],
  x: number,
  z: number,
  dx: number,
  dz: number,
  kind: "thru_right" | "thru" | "left",
) {
  const line = (u: number, v: number, a: number, b: number, width = 0.32) => {
    parts.push(
      quadOnY(
        x + dx * u - dz * v,
        z + dz * u + dx * v,
        x + dx * a - dz * b,
        z + dz * a + dx * b,
        width * 0.5,
        0.022,
      ),
    );
  };
  if (kind === "left") {
    line(-2.35, 0.37, 0.88, 0.37);
    line(0.81, 0.39, 1.51, -0.23);
    line(1.51, -0.17, 1.51, -1.15);
    line(1.47, -1.16, 0.77, -0.42);
    line(1.47, -1.16, 2.17, -0.42);
  } else {
    line(-2.35, 0, 2.17, 0);
    line(2.21, 0, 1.08, -0.68);
    line(2.21, 0, 1.08, 0.68);
    if (kind === "thru_right") {
      line(-1.28, 0, -0.39, 1.18, 0.27);
      line(-0.39, 1.18, -0.48, 0.36, 0.27);
      line(-0.39, 1.18, -1.26, 1.1, 0.27);
    }
  }
}

export interface WorldHandles {
  group: THREE.Group;
  center: THREE.Vector3;
  spanX: number;
  spanZ: number;
  incidentFocus: [number, number] | null;
  junctionCenters: Record<string, [number, number]>;
  edgeCenters: Record<string, [number, number]>;
  applyTheme(dusk: boolean): void;
  updateSignals(signals: Record<string, [number, number, number, number[]]>, simTimeSec: number): void;
  updateHeat(links: Record<string, [number, number, number, number, number, number]>): void;
  updateIncidents(incidents: IncidentEvent[], simTimeSec: number): void;
}

export function buildWorld(
  meta: NetMeta,
  polylines: Record<string, NetPolyline>,
  junctionPolygons: Record<string, Array<[number, number]>>,
  incidents: IncidentEvent[],
  maxAnisotropy = 4,
): WorldHandles {
  const group = new THREE.Group();

  // Derive junction centers strictly from net.xml polygons (accounts for netconvert +180 m shift)
  const junctionCenters: Record<string, [number, number]> = {};
  const asphaltParts: THREE.BufferGeometry[] = [];
  let minJX = Infinity,
    maxJX = -Infinity,
    minJZ = Infinity,
    maxJZ = -Infinity;
  for (const [jid, poly] of Object.entries(junctionPolygons)) {
    if (poly.length < 3) continue;
    let sx = 0,
      sz = 0;
    const shape = new THREE.Shape();
    poly.forEach(([px, py], i) => {
      sx += px;
      sz += -py;
      if (i === 0) shape.moveTo(px, py);
      else shape.lineTo(px, py);
    });
    shape.closePath();
    const jcx = sx / poly.length;
    const jcz = sz / poly.length;
    junctionCenters[jid] = [jcx, jcz];
    if (jcx < minJX) minJX = jcx;
    if (jcx > maxJX) maxJX = jcx;
    if (jcz < minJZ) minJZ = jcz;
    if (jcz > maxJZ) maxJZ = jcz;
    const g = new THREE.ShapeGeometry(shape);
    g.rotateX(-Math.PI / 2);
    g.translate(0, 0.001, 0);
    // Planar UVs in world meters for asphalt texture consistency inside intersections
    const pAttr = g.getAttribute("position");
    const uvArr = new Float32Array(pAttr.count * 2);
    for (let i = 0; i < pAttr.count; i++) {
      uvArr[i * 2] = pAttr.getX(i) * 0.08;
      uvArr[i * 2 + 1] = pAttr.getZ(i) * 0.08;
    }
    g.setAttribute("uv", new THREE.BufferAttribute(uvArr, 2));
    asphaltParts.push(norm(g));
  }

  const cx = Number.isFinite(minJX) ? (minJX + maxJX) * 0.5 : 0;
  const cz = Number.isFinite(minJZ) ? (minJZ + maxJZ) * 0.5 : 0;
  let polyMinX = minJX,
    polyMaxX = maxJX,
    polyMinZ = minJZ,
    polyMaxZ = maxJZ;
  for (const lane of Object.values(polylines)) {
    if (lane.internal) continue;
    for (const [px, py] of lane.points) {
      const pz = -py;
      if (px < polyMinX) polyMinX = px;
      if (px > polyMaxX) polyMaxX = px;
      if (pz < polyMinZ) polyMinZ = pz;
      if (pz > polyMaxZ) polyMaxZ = pz;
    }
  }
  const netW = Number.isFinite(polyMinX) ? polyMaxX - polyMinX : 420;
  const netD = Number.isFinite(polyMinZ) ? polyMaxZ - polyMinZ : 420;
  const spanX = netW + 48;
  const spanZ = netD + 48;

  // A studio sweep and a single batched bevelled base.
  const details = new Masonry();
  const contact = new Grounding();
  const groundMat = new THREE.MeshBasicMaterial({
    color: THEME_DAY.ground,
    map: makeStudioFloor(netW, netD),
    toneMapped: false,
  });
  const sweep = Math.max(netW, netD) * 2.6;
  const floorGeo = new THREE.PlaneGeometry(6500, 6500);
  const floorUv = floorGeo.getAttribute("uv");
  for (let i = 0; i < floorUv.count; i++)
    floorUv.setXY(
      i,
      0.5 + ((floorUv.getX(i) - 0.5) * 6500) / sweep,
      0.5 + ((floorUv.getY(i) - 0.5) * 6500) / sweep,
    );
  const ground = new THREE.Mesh(floorGeo, groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(cx, -18.6, cz);
  group.add(ground);

  const plinth = museumBase(cx, cz, netW, netD).mount(group);
  plinth.castShadow = false;
  const plinthMat = plinth.material;

  // Layer 0: Asphalt (y = 0.00 m), Layer 1: Heat Overlay (y = 0.01 m), Layer 2: White + Double-Yellow Markings (y = 0.02..0.022 m)
  const markingParts: THREE.BufferGeometry[] = [];
  const yellowParts: THREE.BufferGeometry[] = [];
  const heatParts: THREE.BufferGeometry[] = [];
  const heatRanges: Record<string, [number, number]> = {};
  const metalParts: THREE.BufferGeometry[] = [];
  let heatCursor = 0;
  const edgeCenters: Record<string, [number, number]> = {};
  const heatAmber = new THREE.Color(0xf59e0b);
  const heatRed = new THREE.Color(0xdc2626);
  const heatClear = new THREE.Color(0x363d4a);

  const edgeGroups = new Map<string, NetPolyline[]>();
  for (const lane of Object.values(polylines)) {
    if (lane.internal) continue;
    const list = edgeGroups.get(lane.edge) ?? [];
    list.push(lane);
    edgeGroups.set(lane.edge, list);
    for (let i = 0; i + 1 < lane.points.length; i++) {
      const a = lane.points[i]!;
      const b = lane.points[i + 1]!;
      asphaltParts.push(quadOnY(a[0], -a[1], b[0], -b[1], lane.width * 0.56, 0.0, 0.08, 0.08));
    }
  }

  const approaches = new Set(Object.values(meta.specs).flatMap((spec) => spec.in));
  for (const [edgeId, lanes] of edgeGroups.entries()) {
    const entering = approaches.has(edgeId);
    const info = edgeMidpointAndDir(polylines, edgeId);
    if (!info) continue;
    edgeCenters[edgeId] = [info.mx, info.mz];

    const ribbon = quadOnY(info.ax, info.az, info.bx, info.bz, 4.72, 0.01);
    const pattern = [ribbon];
    const ux = (info.bx - info.ax) / Math.max(1, info.len),
      uz = (info.bz - info.az) / Math.max(1, info.len);
    // Repeated slashes distinguish a congested direction even in grayscale.
    for (let u = 10; u < info.len - 10; u += 6.5) {
      const x = info.ax + ux * u,
        z = info.az + uz * u;
      for (const sign of [-1, 1]) {
        pattern.push(
          quadOnY(
            x - uz * 4.46 * sign,
            z + ux * 4.46 * sign,
            x + ux * 1.76 - uz * 3.1 * sign,
            z + uz * 1.76 + ux * 3.1 * sign,
            0.29,
            0.012,
          ),
        );
      }
    }
    const heatGeo = mergeGeometries(pattern, false)!;
    const vCount = heatGeo.getAttribute("position").count;
    heatGeo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(vCount * 4), 4));
    heatParts.push(heatGeo);
    heatRanges[edgeId] = [heatCursor, vCount];
    heatCursor += vCount;

    const dx = ux,
      dz = uz;
    const sbX = info.bx - dx * 0.9;
    const sbZ = info.bz - dz * 0.9;
    // Only signalized approaches have stop bars.
    if (entering)
      markingParts.push(
        quadOnY(sbX - dz * 4.7, sbZ + dx * 4.7, sbX + dz * 4.7, sbZ - dx * 4.7, 0.28, 0.02),
      );
    // Zebra crosswalk stripes
    if (entering)
      for (let s = -4; s <= 4; s += 1.6) {
        const sx = info.bx - dx * 2.3 + dz * s;
        const sz = info.bz - dz * 2.3 - dx * s;
        markingParts.push(
          quadOnY(sx - dx * 0.9, sz - dz * 0.9, sx + dx * 0.9, sz + dz * 0.9, 0.36, 0.02),
        );
      }

    // Crisp outer white shoulder edge line on lane 0
    const l0 = laneEndGeometry(polylines, `${edgeId}_0`);
    if (l0 && l0.len > 6) {
      const rx = -l0.dz;
      const rz = l0.dx;
      const off = l0.width * 0.5 - 0.14;
      markingParts.push(
        quadOnY(
          l0.ax + l0.dx * 1.0 + rx * off,
          l0.az + l0.dz * 1.0 + rz * off,
          l0.bx - l0.dx * 1.2 + rx * off,
          l0.bz - l0.dz * 1.2 + rz * off,
          0.09,
          0.02,
        ),
      );
    }

    // Double-yellow centerline along inner left edge of lane 2 (facing opposing direction!)
    const l2 = laneEndGeometry(polylines, `${edgeId}_2`);
    if (l2 && l2.len > 8) {
      const lx = l2.dz;
      const lz = -l2.dx;
      const off = l2.width * 0.5 - 0.225;
      yellowParts.push(
        quadOnY(
          l2.ax + l2.dx * 0.8 + lx * off,
          l2.az + l2.dz * 0.8 + lz * off,
          l2.bx - l2.dx * 1.5 + lx * off,
          l2.bz - l2.dz * 1.5 + lz * off,
          0.106,
          0.021,
        ),
      );
    }

    // Outer road portal abutment cap where road touches the edge of the architectural plinth
    const atMinX = Math.abs(info.ax - polyMinX) < 12;
    const atMaxX = Math.abs(info.ax - polyMaxX) < 12;
    const atMinZ = Math.abs(info.az - polyMinZ) < 12;
    const atMaxZ = Math.abs(info.az - polyMaxZ) < 12;
    if (atMinX || atMaxX || atMinZ || atMaxZ) {
      const cap = new THREE.BoxGeometry(10.8, 0.65, 1.4);
      cap.rotateY(Math.atan2(dx, dz));
      cap.translate(info.ax - dx * 0.7, 0.14, info.az - dz * 0.7);
      metalParts.push(norm(cap));
    }

    // Dashed lane dividers + solid 35 m left-turn pocket divider
    const solidStart = entering ? Math.max(2, info.len - 36) : info.len;
    if (lanes.length >= 2) {
      for (let d = 0; d < info.len - 6; d += 7.5) {
        const s0 = d + 1;
        const s1 = Math.min(info.len - 4, d + 3.8);
        if (s1 <= s0) continue;
        markingParts.push(
          quadOnY(
            info.ax + dx * s0 + dz * -1.6,
            info.az + dz * s0 - dx * -1.6,
            info.ax + dx * s1 + dz * -1.6,
            info.az + dz * s1 - dx * -1.6,
            0.09,
            0.02,
          ),
        );
        if (s0 < solidStart) {
          const dEnd = Math.min(s1, solidStart);
          markingParts.push(
            quadOnY(
              info.ax + dx * s0 + dz * 1.6,
              info.az + dz * s0 - dx * 1.6,
              info.ax + dx * dEnd + dz * 1.6,
              info.az + dz * dEnd - dx * 1.6,
              0.09,
              0.02,
            ),
          );
        }
      }
      if (entering && info.len > 14) {
        markingParts.push(
          quadOnY(
            info.ax + dx * solidStart + dz * 1.6,
            info.az + dz * solidStart - dx * 1.6,
            info.ax + dx * (info.len - 1.5) + dz * 1.6,
            info.az + dz * (info.len - 1.5) - dx * 1.6,
            0.11,
            0.021,
          ),
        );
      }
      if (entering)
        for (const [suffix, kind] of [
          ["_0", "thru_right"],
          ["_1", "thru"],
          ["_2", "left"],
        ] as const) {
          const lg = laneEndGeometry(polylines, edgeId + suffix);
          if (!lg || lg.len < 16) continue;
          paintArrow(markingParts, lg.bx - lg.dx * 8.5, lg.bz - lg.dz * 8.5, lg.dx, lg.dz, kind);
        }
    }
  }

  // Subtle corner box-junction markers around each traffic-light intersection
  for (const [, [jx, jz]] of Object.entries(junctionCenters)) {
    const r = 8.4;
    for (const [sx, sz] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ] as const) {
      markingParts.push(quadOnY(jx + sx * r, jz + sz * r, jx + sx * (r - 1.8), jz + sz * r, 0.08, 0.02));
      markingParts.push(quadOnY(jx + sx * r, jz + sz * r, jx + sx * r, jz + sz * (r - 1.8), 0.08, 0.02));
    }
  }

  const heatMerged = mergeGeometries(heatParts, false)!;
  const heatColorAttr = heatMerged.getAttribute("color") as THREE.BufferAttribute;
  group.add(
    new THREE.Mesh(
      heatMerged,
      new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }),
    ),
  );

  const asphaltTex = makeAsphaltTextures(maxAnisotropy);
  const asphaltMat = new THREE.MeshStandardMaterial({
    color: THEME_DAY.asphaltTint,
    map: asphaltTex.map,
    roughnessMap: asphaltTex.roughnessMap,
    bumpMap: asphaltTex.bumpMap,
    bumpScale: 0.08,
    roughness: 1.0,
    metalness: 0.06,
  });
  const asphaltMesh = new THREE.Mesh(mergeGeometries(asphaltParts, false)!, asphaltMat);
  asphaltMesh.receiveShadow = true;
  group.add(asphaltMesh);

  // White and yellow road paint share a draw call, preserving their independent theme tints.
  const paint = mergeGeometries([...markingParts, ...yellowParts], false)!;
  const nWhite = markingParts.reduce((sum, g) => sum + g.getAttribute("position").count, 0);
  const tints = new THREE.BufferAttribute(new Float32Array(3 * paint.getAttribute("position").count), 3);
  paint.setAttribute("color", tints);
  function paintRoads(theme: ThemeTokens) {
    const white = new THREE.Color(theme.marking),
      yellow = new THREE.Color(theme.markingYellow);
    for (let k = 0; k < tints.count; k++) {
      const col = k < nWhite ? white : yellow;
      tints.setXYZ(k, col.r, col.g, col.b);
    }
    tints.needsUpdate = true;
  }
  paintRoads(THEME_DAY);
  group.add(
    new THREE.Mesh(paint, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.68 })),
  );

  // Build world-scale sidewalk pads, parks, reflective water basins, 6 architectural archetypes, trees, lamps, shelters
  const sidewalkParts: THREE.BufferGeometry[] = [];
  const facadeParts: Record<FacadeStyle, THREE.BufferGeometry[]> = {
    glass: [],
    limestone: [],
    terracotta: [],
    concrete: [],
  };
  const roofParts: THREE.BufferGeometry[] = [];
  const solarParts: THREE.BufferGeometry[] = [];
  const parkParts: THREE.BufferGeometry[] = [];
  const waterParts: THREE.BufferGeometry[] = [];

  const lampBulbParts: THREE.BufferGeometry[] = [];
  const lampPoolParts: THREE.BufferGeometry[] = [];

  // Ground cover extends from the street grid to the plinth edge.
  parkParts.push(flatRectOnY(cx, cz, netW + 22, netD + 22, -0.04, 42));

  const forest = nursery(group, contact);
  const addTree = forest.tree;

  const addLamp = (lx: number, lz: number, nx: number, nz: number) => {
    const pole = new THREE.CylinderGeometry(0.09, 0.13, 5.2, 6);
    pole.translate(lx, 0.18 + 2.6, lz);
    metalParts.push(norm(pole));
    const arm = new THREE.BoxGeometry(0.1, 0.1, 1.5);
    arm.rotateY(Math.atan2(nx, nz));
    arm.translate(lx + nx * 0.72, 5.38, lz + nz * 0.72);
    metalParts.push(norm(arm));
    const bulb = new THREE.SphereGeometry(0.24, 6, 5);
    bulb.translate(lx + nx * 1.35, 5.25, lz + nz * 1.35);
    lampBulbParts.push(norm(bulb));
    const pool = new THREE.PlaneGeometry(22, 22);
    pool.rotateX(-Math.PI / 2);
    pool.translate(lx + nx * 2.8, 0.201, lz + nz * 2.8);
    lampPoolParts.push(norm(pool));
  };

  // Fill the corner behind each surveyed curb return up to the two sidewalk ends.
  for (const [id, poly] of Object.entries(junctionPolygons)) {
    const center = junctionCenters[id];
    if (!center) continue;
    const [x, z] = center;
    for (const sx of [-1, 1])
      for (const sz of [-1, 1]) {
        const corner = poly
          .map(([u, v]) => [u, -v] as const)
          .filter(([u, v]) => (u - x) * sx > 0 && (v - z) * sz > 0)
          .sort((a, b) => sx * (b[0] - a[0]));
        if (corner.length < 2) continue;
        const points = corner.map(([u, v]) => new THREE.Vector2(u, -v));
        const a = corner[0]!,
          b = corner.at(-1)!;
        points.push(
          new THREE.Vector2(b[0], -(b[1] + sz * 4)),
          new THREE.Vector2(a[0] + sx * 4, -(b[1] + sz * 4)),
          new THREE.Vector2(a[0] + sx * 4, -a[1]),
        );
        const curb = new THREE.ShapeGeometry(new THREE.Shape(points));
        curb.rotateX(-Math.PI / 2);
        curb.translate(0, 0.175, 0);
        const pos = curb.getAttribute("position"),
          uv = curb.getAttribute("uv");
        for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) * 0.16, pos.getZ(i) * 0.16);
        sidewalkParts.push(norm(curb));
        for (let i = 1; i < corner.length; i++)
          details.line(corner[i - 1]!, corner[i]!, 0.27, 0, 0.19, 0xd2caba);
      }
  }

  // A continuous boulevard outside the surveyed kerb, ending clear of each crossing.
  let avenue = 0;
  for (const [id] of edgeGroups) {
    const edge = laneEndGeometry(polylines, id + "_0");
    if (!edge || edge.len < 8) continue;
    const { dx, dz, ax, az, bx, bz, width, len } = edge;
    const nx = -dz,
      nz = dx,
      off = width * 0.5;
    const curbX = ax + nx * (off + 0.26),
      curbZ = az + nz * (off + 0.26);
    sidewalkParts.push(
      quadOnY(
        curbX + nx * 1.53,
        curbZ + nz * 1.53,
        bx + nx * (off + 1.79),
        bz + nz * (off + 1.79),
        1.53,
        0.177,
        0.16,
        0.16,
      ),
    );
    details.line(
      [curbX, curbZ],
      [bx + nx * (off + 0.26), bz + nz * (off + 0.26)],
      0.35,
      -0.022,
      0.215,
      0xd2caba,
    );
    const count = Math.max(0, Math.floor((len - 8) / 14));
    for (let i = 0; i < count; i++) {
      const distance = ((i + 1) * len) / (count + 1);
      const x = curbX + dx * distance,
        z = curbZ + dz * distance;
      const seed = avenue * 97 + i * 29;
      if (i % 3 === 1) addLamp(x + nx * 0.9, z + nz * 0.9, -nx, -nz);
      const along = i % 4 === 2 ? 7.3 : 5.1;
      const tx = x + nx * 4.67,
        tz = z + nz * 4.67;
      details.box(tx, -0.027, tz, dx ? along : 2.45, 0.26, dz ? along : 2.45, 0x68834d, 0.65);
      addTree(tx, tz, 0.62 + (seed % 9) * 0.026, seed, 0.23);
    }
    avenue++;
  }

  const addSolarArray = (px: number, pz: number, roofY: number, w: number, d: number) => {
    const cols = Math.max(1, Math.min(5, Math.floor((w * 0.56) / 3.1)));
    const rows = Math.max(1, Math.min(6, Math.floor((d - 3.4) / 2.8)));
    const pw = 2.6;
    const pd = 1.9;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const sx = px - w * 0.17 + (c - (cols - 1) * 0.5) * 3.1;
        const sz = pz + (r - (rows - 1) * 0.5) * 2.8;
        const panel = new THREE.PlaneGeometry(pw, pd);
        panel.rotateX(-Math.PI / 2 + 0.24);
        panel.translate(sx, roofY + 0.42, sz);
        solarParts.push(norm(panel));
        const rack = new THREE.BoxGeometry(pw * 0.85, 0.28, 0.22);
        rack.translate(sx, roofY + 0.14, sz + 0.35);
        metalParts.push(norm(rack));
      }
    }
  };

  const { arcade, roof, hip } = architecturalDetails(details, contact);

  const addBuildingArchetype = (
    px: number,
    pz: number,
    bw: number,
    bd: number,
    h: number,
    archetype: number,
    seed: number,
  ) => {
    const foundation = (x: number, z: number, w: number, d: number) => {
      contact.shade(x, 0.189, z, w, d, 3.5, 0.48);
      details.box(x, 0.18, z, w + 0.35, 0.38, d + 0.35, 0x70695e);
    };
    const styles: FacadeStyle[] = ["glass", "limestone", "terracotta", "concrete", "glass", "concrete"];
    const style = styles[archetype % styles.length]!;
    const bucket = facadeParts[style];

    if (archetype === 3 && bw > 12 && bd > 12) {
      // A pair of townhouses shares a street wall, while each has its own roof line.
      const split = Math.max(bw, bd) > 25 ? 2 : 1;
      const alongX = bw > bd;
      const w = alongX ? bw / split - 1.15 : bw - 1.5,
        d = alongX ? bd - 1.5 : bd / split - 1.15;
      for (let i = 0; i < split; i++) {
        const x = px + (alongX ? ((i - 0.5) * bw) / 2 : 0) * (split - 1);
        const z = pz + (alongX ? 0 : ((i - 0.5) * bd) / 2) * (split - 1);
        const rise = Math.min(h * 0.31, 3.65);
        const top = h - rise + 0.18 - i * 0.75;
        foundation(x, z, w, d);
        addFacadeBox(
          (seed + i) % 2 ? facadeParts.terracotta : facadeParts.limestone,
          roofParts,
          x,
          z,
          0.18,
          w,
          top - 0.18,
          d,
        );
        arcade(x, z, w, d, 2.85, seed + i);
        hip(x, z, top + 0.06, w, d, seed, rise);
      }
      return;
    }

    if (archetype === 2 && bw > 18 && bd > 18) {
      // L-shaped courtyard apartment wrapping a pocket garden
      const wingW = bw * 0.44;
      const wingD = bd * 0.44;
      foundation(px - bw * 0.28, pz, wingW, bd);
      foundation(px + bw * 0.18, pz - bd * 0.28, bw * 0.54, wingD);
      addFacadeBox(facadeParts.terracotta, roofParts, px - bw * 0.28, pz, 0.18, wingW, h, bd);
      addFacadeBox(
        facadeParts.terracotta,
        roofParts,
        px + bw * 0.18,
        pz - bd * 0.28,
        0.18,
        bw * 0.54,
        h * 0.92,
        wingD,
      );
      roof(px - bw * 0.28, pz, 0.18 + h, wingW, bd, seed);
      roof(px + bw * 0.18, pz - bd * 0.28, 0.18 + h * 0.92, bw * 0.54, wingD, seed + 7);
      arcade(px - bw * 0.28, pz, wingW, bd, 3.05, seed);
      const garden = flatRectOnY(px + bw * 0.22, pz + bd * 0.22, bw * 0.46, bd * 0.46, 0.22, 16);
      parkParts.push(garden);
      addTree(px + bw * 0.22, pz + bd * 0.22, 0.85, seed);
      return;
    }

    if (archetype === 4 && h < 8.5) {
      // Civic transit pavilion: glazed core, bright architectural roof slab + thin steel fascia + skylight strip
      const cRoofY = 0.18 + h * 0.72;
      foundation(px, pz, bw * 0.82, bd * 0.78);
      addFacadeBox(facadeParts.glass, roofParts, px, pz, 0.18, bw * 0.82, h * 0.72, bd * 0.78);
      const canopySlab = new THREE.BoxGeometry(bw * 1.02, 0.42, bd * 0.98);
      canopySlab.translate(px, cRoofY + 0.21, pz);
      sidewalkParts.push(norm(canopySlab));
      for (const sign of [-1, 1]) {
        const x = px + bw * 0.17 * sign;
        details.box(x, cRoofY + 0.42, pz, bw * 0.24, 0.72, bd * 0.67, 0x557886);
        for (let k = -3; k <= 3; k++)
          details.box(x, cRoofY + 1.14, pz + k * bd * 0.108, bw * 0.24, 0.12, 0.25, 0xabc4bf);
        details.box(px + bw * 0.45 * sign, 0.18, pz, 0.38, cRoofY - 0.18, bd * 0.65, 0x657586);
      }
      roof(px, pz, cRoofY + 0.42, bw * 1.02, bd * 0.98, seed, "crown");
      return;
    }

    // Standard stepped podium + upper shaft (glass office, limestone solar block, terracotta mixed-use, concrete landmark)
    foundation(px, pz, bw, bd);
    const podiumH = Math.min(h * 0.36, 3.6);
    addFacadeBox(bucket, roofParts, px, pz, 0.18, bw, podiumH, bd);
    arcade(px, pz, bw, bd, podiumH + 0.18, seed);
    const inset = archetype === 5 ? 0.78 : archetype === 0 ? 0.88 : 0.84;
    const upperW = Math.max(6, bw * inset);
    const upperD = Math.max(6, bd * inset);
    const upperH = Math.max(2.4, h - podiumH);
    addFacadeBox(bucket, roofParts, px, pz, 0.18 + podiumH, upperW, upperH, upperD);
    const roofY = 0.18 + h;
    roof(
      px,
      pz,
      roofY,
      upperW,
      upperD,
      seed,
      archetype === 1 ? "solar" : archetype === 5 ? "crown" : "mixed",
    );

    if (archetype === 1 && upperW > 11 && upperD > 11) {
      addSolarArray(px, pz, roofY, upperW, upperD);
    } else if (archetype === 5 && upperW > 12 && upperD > 12) {
      // Architectural mid-block landmark chamfered crown setback
      const crownH = 2.1;
      addFacadeBox(facadeParts.glass, roofParts, px, pz, roofY, upperW * 0.62, crownH, upperD * 0.62);
      roof(px, pz, roofY + crownH, upperW * 0.62, upperD * 0.62, seed + 3);
    }
  };

  const uniqSorted = (vals: number[]) => {
    const out: number[] = [];
    for (const v of [...vals].sort((a, b) => a - b)) {
      if (out.length === 0 || Math.abs(v - out[out.length - 1]!) > 5) out.push(v);
    }
    return out;
  };
  const xs = uniqSorted(Object.values(junctionCenters).map(([x]) => x));
  const ys = uniqSorted(Object.values(junctionCenters).map(([, z]) => -z));

  for (let gx = -1; gx < xs.length; gx++) {
    for (let gy = -1; gy < ys.length; gy++) {
      const bx0 = gx === -1 ? xs[0]! - 68 : xs[gx]! + 16;
      const bx1 = gx === xs.length - 1 ? xs[xs.length - 1]! + 68 : xs[gx + 1]! - 16;
      const by0 = gy === -1 ? ys[0]! - 68 : ys[gy]! + 16;
      const by1 = gy === ys.length - 1 ? ys[ys.length - 1]! + 68 : ys[gy + 1]! - 16;
      const w = bx1 - bx0;
      const d = by1 - by0;
      if (w < 14 || d < 14) continue;
      const mx = (bx0 + bx1) * 0.5;
      const mz = -(by0 + by1) * 0.5;

      // Sidewalk pad with world-scaled paver top
      const padBox = new THREE.BoxGeometry(w, 0.2, d);
      padBox.translate(mx, 0.08, mz);
      const pAttr = padBox.getAttribute("position");
      const uvArr = new Float32Array(pAttr.count * 2);
      for (let i = 0; i < pAttr.count; i++) {
        uvArr[i * 2] = pAttr.getX(i) * 0.14;
        uvArr[i * 2 + 1] = pAttr.getZ(i) * 0.14;
      }
      padBox.setAttribute("uv", new THREE.BufferAttribute(uvArr, 2));
      sidewalkParts.push(norm(padBox));

      const hash = Math.abs((gx + 3) * 73 + (gy + 5) * 137);
      const isEdgePad = gx === -1 || gy === -1 || gx === xs.length - 1 || gy === ys.length - 1;

      // Streetlamps lining major interior block curbs (well clear of intersection corners)
      if (!isEdgePad && w > 40) {
        addLamp(bx0 + 14, -(by0 + 1.4), 0, 1);
        addLamp(bx1 - 14, -(by1 - 1.4), 0, -1);
      }
      if (!isEdgePad && d > 40) {
        addLamp(bx0 + 1.4, -(by1 - 14), 1, 0);
        addLamp(bx1 - 1.4, -(by0 + 14), -1, 0);
      }

      // Street boulevard trees on wide blocks (stop >= 12 m clear of corners)
      if (!isEdgePad && w > 64) {
        addTree(mx - 12, -(by0 + 2.2), 0.72, hash + 5);
        addTree(mx + 12, -(by1 - 2.2), 0.72, hash + 11);
      }

      if (hash % 7 === 0 && w > 48 && d > 42) {
        // Botanical city park with mowed lawn stripes, stone paths, and optional reflecting basin
        parkParts.push(flatRectOnY(mx, mz, w - 4, d - 4, 0.21, 20));
        // Criss-cross stone park walkways
        sidewalkParts.push(flatRectOnY(mx, mz, w - 4, 3.0, 0.225, 10));
        sidewalkParts.push(flatRectOnY(mx, mz, 3.0, d - 4, 0.225, 10));
        if (w > 46 && d > 42) {
          // Pale limestone fountain rim + dark-teal reflective water pool
          const fw = Math.min(20, w * 0.28);
          const fd = Math.min(14, d * 0.28);
          const rim = new THREE.BoxGeometry(fw + 1.6, 0.28, fd + 1.6);
          rim.translate(mx, 0.3, mz);
          sidewalkParts.push(norm(rim));
          waterParts.push(flatRectOnY(mx, mz, fw, fd, 0.45, 10));
          details.round(mx, 0.45, mz, 2.1, 2.1, 0.48, 0xd5c8ae);
          details.round(mx, 0.93, mz, 0.63, 0.63, 1.82, 0xbbab8f);
          details.round(mx, 2.75, mz, 1.57, 1.57, 0.31, 0x678686);
          details.round(mx, 3.06, mz, 0.54, 0.54, 0.8, 0xb9996a);
        }
        const cols = Math.max(2, Math.floor(w / 14));
        const rows = Math.max(2, Math.floor(d / 14));
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const tx =
              mx -
              w * 0.34 +
              ((c + 0.5) / cols) * (w * 0.68) +
              (((hash + r * 7 + c * 13) % 5) - 2) * 1.4;
            const tz =
              mz -
              d * 0.34 +
              ((r + 0.5) / rows) * (d * 0.68) +
              (((hash + r * 11 + c * 3) % 5) - 2) * 1.4;
            if (
              (Math.abs(tx - mx) < 13 && Math.abs(tz - mz) < 11) ||
              Math.abs(tx - mx) < 3 ||
              Math.abs(tz - mz) < 3
            )
              continue;
            addTree(tx, tz, 0.85 + ((hash + r + c) % 3) * 0.22, hash + r * 3 + c);
          }
        }
      } else {
        const nxSub = w > 140 ? 4 : w > 90 ? 3 : w > 55 ? 2 : 1;
        const nySub = d > 140 ? 4 : d > 90 ? 3 : d > 55 ? 2 : 1;
        const alley = 7.5;
        const margin = 4.6;
        const cellW = (w - margin * 2 - alley * (nxSub - 1)) / nxSub;
        const cellD = (d - margin * 2 - alley * (nySub - 1)) / nySub;

        // Add sleek steel BRT transit shelter along occasional mid-block curbs
        if (!isEdgePad && w > 58 && hash % 3 === 1) {
          const sx = mx;
          const sz = -(by0 + 1.9);
          const sRoof = new THREE.BoxGeometry(7.2, 0.16, 2.2);
          sRoof.translate(sx, 2.75, sz);
          metalParts.push(norm(sRoof));
          for (const pxOff of [-3.3, 3.3]) {
            const sp = new THREE.BoxGeometry(0.14, 2.55, 0.14);
            sp.translate(sx + pxOff, 1.45, sz - 0.85);
            metalParts.push(norm(sp));
          }
        }

        for (let sx = 0; sx < nxSub; sx++) {
          for (let sy = 0; sy < nySub; sy++) {
            const pHash = ((hash * 31 + sx * 17 + sy * 29) * 2654435761) >>> 10;
            const px = bx0 + margin + cellW * (sx + 0.5) + alley * sx;
            const pz = -(by0 + margin + cellD * (sy + 0.5) + alley * sy);
            if ((nxSub > 1 || nySub > 1) && pHash % 7 === 0) {
              parkParts.push(flatRectOnY(px, pz, cellW, cellD, 0.215, 16));
              // Pocket commons with a diagonal walk, benches, and staggered shade trees.
              const flip = pHash % 2 ? 1 : -1;
              details.line(
                [px - cellW * 0.5, pz + flip * cellD * 0.4],
                [px + cellW * 0.5, pz - flip * cellD * 0.4],
                2.42,
                0.225,
                0,
                0xd0c3a8,
              );
              for (const s of [-1, 1]) {
                details.box(px + cellW * 0.15 * s, 0.23, pz + flip * 1.6 * s, 3.5, 0.62, 0.81, 0xb28053);
                for (let k = 0; k < 4; k++) {
                  const tx = px + s * cellW * (0.12 + 0.22 * (k % 2));
                  const tz = pz + flip * s * cellD * (0.12 + 0.23 * Math.floor(k / 2));
                  addTree(tx, tz, 1.04 + ((pHash + k) % 4) * 0.14, pHash + k + s, 0.216);
                }
              }
              continue;
            }
            const isCorner = (sx === 0 || sx === nxSub - 1) && (sy === 0 || sy === nySub - 1);
            // Low corners keep the queues visible, with taller mid-block offices.
            const h = isEdgePad
              ? isCorner
                ? 5.8 + (pHash % 3) * 0.76
                : 10 + (pHash % 6) * 1.15
              : isCorner
                ? 5.5 + (pHash % 3) * 0.68
                : 10.2 + (pHash % 6) * 1.35;
            const arch = isCorner ? (pHash >> 7) % 5 : (pHash >> 7) % 6;
            addBuildingArchetype(
              px,
              pz,
              Math.max(9, cellW - 1.6),
              Math.max(9, cellD - 1.6),
              h,
              arch,
              pHash,
            );
          }
        }
      }
    }
  }

  // Satellite buildings occupy the two strips between each corner park and its avenues.
  if (xs.length && ys.length)
    for (const sx of [-1, 1])
      for (const sz of [-1, 1]) {
        const x = sx < 0 ? xs[0]! : xs.at(-1)!;
        const z = sz < 0 ? -ys.at(-1)! : -ys[0]!;
        for (const side of [false, true]) {
          const span = side
            ? sx < 0
              ? x - polyMinX
              : polyMaxX - x
            : sz < 0
              ? z - polyMinZ
              : polyMaxZ - z;
          if (span < 130) continue;
          const along = Math.min(95, span - 82);
          const mx = x + sx * (side ? 74 + along / 2 : 42),
            mz = z + sz * (side ? 42 : 74 + along / 2);
          const w = side ? along : 50,
            d = side ? 50 : along;
          sidewalkParts.push(flatRectOnY(mx, mz, w, d, 0.18, 8));
          for (const s of [-1, 1]) {
            const seed = 1727 + 31 * sx + 19 * sz + Number(side) * 47 + s * 71;
            const px = mx + (side ? (s * along) / 4 : 0),
              pz = mz + (side ? 0 : (s * along) / 4);
            addBuildingArchetype(
              px,
              pz,
              side ? along / 2 - 10 : 29,
              side ? 29 : along / 2 - 10,
              8.5 + (seed % 8),
              seed % 6,
              seed,
            );
            addTree(px + (side ? 0 : 19), pz + (side ? 19 : 0), 1.05, seed);
            addTree(px - (side ? 0 : 19), pz - (side ? 19 : 0), 0.98, seed + 5);
          }
        }
      }
  if (xs.length && ys.length)
    landscape(
      details,
      addTree,
      contact,
      xs,
      ys,
      addBuildingArchetype,
      polyMinX,
      polyMaxX,
      polyMinZ,
      polyMaxZ,
    );
  forest.mount();
  const streetFurniture = details.mount(group);
  contact.mount(group);
  const swTex = makeSidewalkTextures(maxAnisotropy);
  const sidewalkMat = new THREE.MeshStandardMaterial({
    color: THEME_DAY.sidewalkTint,
    map: swTex.map,
    bumpMap: swTex.bumpMap,
    bumpScale: 0.05,
    roughness: 0.86,
    metalness: 0.02,
  });
  const sidewalkMesh = new THREE.Mesh(mergeGeometries(sidewalkParts, false)!, sidewalkMat);
  sidewalkMesh.receiveShadow = true;
  sidewalkMesh.castShadow = true;
  group.add(sidewalkMesh);

  // 4 distinct procedural PBR facade buckets
  const facadeMats: Record<FacadeStyle, THREE.MeshStandardMaterial> = {} as Record<
    FacadeStyle,
    THREE.MeshStandardMaterial
  >;
  (["glass", "limestone", "terracotta", "concrete"] as FacadeStyle[]).forEach((style) => {
    if (!facadeParts[style].length) return;
    const tex = makeFacadeAtlas(style, maxAnisotropy);
    const mat = new THREE.MeshStandardMaterial({
      color: THEME_DAY.facadeTint,
      map: tex.map,
      roughnessMap: tex.roughnessMap,
      bumpMap: tex.bumpMap,
      bumpScale: style === "glass" ? 0.04 : 0.09,
      emissive: 0xffffff,
      emissiveMap: tex.emissiveMap!,
      emissiveIntensity: THEME_DAY.facadeEmissive,
      roughness: 1.0,
      metalness: style === "glass" ? 0.42 : 0.05,
      envMapIntensity: style === "glass" ? 1.65 : 0.9,
    });
    facadeMats[style] = mat;
    if (facadeParts[style].length) {
      const m = new THREE.Mesh(mergeGeometries(facadeParts[style], false)!, mat);
      m.castShadow = true;
      m.receiveShadow = true;
      group.add(m);
    }
  });

  const roofTex = makeRoofTextures(maxAnisotropy);
  const roofMat = new THREE.MeshStandardMaterial({
    color: THEME_DAY.roofTint,
    map: roofTex.map,
    bumpMap: roofTex.bumpMap,
    bumpScale: 0.05,
    roughness: 0.9,
    metalness: 0.02,
  });
  if (roofParts.length) {
    const rm = new THREE.Mesh(mergeGeometries(roofParts, false)!, roofMat);
    rm.receiveShadow = true;
    rm.castShadow = true;

    group.add(rm);
  }

  const solarMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: makeSolarPanelTexture(maxAnisotropy),
    roughness: 0.18,
    metalness: 0.65,
    envMapIntensity: 1.5,
  });
  if (solarParts.length) {
    const sm = new THREE.Mesh(mergeGeometries(solarParts, false)!, solarMat);
    sm.castShadow = true;
    group.add(sm);
  }

  const parkMat = new THREE.MeshStandardMaterial({
    color: THEME_DAY.parkTint,
    map: makeParkGrassTexture(maxAnisotropy),
    roughness: 0.94,
    metalness: 0.0,
  });
  if (parkParts.length) {
    const pm = new THREE.Mesh(mergeGeometries(parkParts, false)!, parkMat);
    pm.receiveShadow = true;
    group.add(pm);
  }

  const waterMat = new THREE.MeshStandardMaterial({
    color: THEME_DAY.water,
    roughness: 0.08,
    metalness: 0.22,
    envMapIntensity: 1.75,
  });
  if (waterParts.length) {
    group.add(new THREE.Mesh(mergeGeometries(waterParts, false)!, waterMat));
  }

  // One batch for phase bars, turn arrows, green-age rings, gantry lenses and lamp bulbs.
  const sigParts: THREE.BufferGeometry[] = [];
  const sigEntries: Array<{ jid: string; axis: number; isLeft: boolean; start: number; count: number }> =
    [];
  const clocks: Array<{ jid: string; start: number }> = [];
  const segments = 24;
  let sigCursor = 0;
  for (const [jid, spec] of Object.entries(meta.specs)) {
    const center = junctionCenters[jid];
    if (center) {
      clocks.push({ jid, start: sigCursor });
      for (let i = 0; i < segments; i++) {
        const a = (i * Math.PI * 2) / segments,
          b = ((i + 0.82) * Math.PI * 2) / segments;
        const [x, z] = center;
        const tick = quadOnY(
          x + 4.8 * Math.sin(a),
          z - 4.8 * Math.cos(a),
          x + 4.8 * Math.sin(b),
          z - 4.8 * Math.cos(b),
          0.24,
          0.026,
        );
        sigParts.push(setVertexColor(tick, new THREE.Color(0x4e5762)));
        sigCursor += 6;
      }
    }
    for (let d = 0; d < 4; d++) {
      const edgeId = spec.in[d]!;
      const info = edgeMidpointAndDir(polylines, edgeId);
      if (!info) continue;
      const dx = (info.bx - info.ax) / Math.max(1, info.len);
      const dz = (info.bz - info.az) / Math.max(1, info.len);
      const px = info.bx + dx * 0.85;
      const pz = info.bz + dz * 0.85;

      const pole = new THREE.BoxGeometry(0.3, 5.5, 0.3);
      pole.translate(px - dz * 5.6, 2.75, pz + dx * 5.6);
      metalParts.push(norm(pole));
      const arm = new THREE.BoxGeometry(0.22, 0.22, 9.62);
      const ang = Math.atan2(dx, dz);
      arm.rotateY(ang + Math.PI / 2);
      arm.translate(px - dz * 0.83, 5.35, pz + dx * 0.83);
      metalParts.push(norm(arm));

      for (const isLeft of [false, true]) {
        // Two independently addressed heads. The left head sits over the turn pocket.
        const off = isLeft ? -3.2 : 1.65;
        const head = new THREE.BoxGeometry(0.84, 1.55, 0.45);
        head.rotateY(ang);
        head.translate(px - dz * off, 4.95, pz + dx * off);
        metalParts.push(norm(head));
        const barGeo = isLeft
          ? quadOnY(px + dz * 1.98, pz - dx * 1.98, px + dz * 4.6, pz - dx * 4.6, 0.66, 0.025)
          : quadOnY(px - dz * 4.5, pz + dx * 4.5, px + dz * 1.23, pz - dx * 1.23, 0.66, 0.025);
        const lensGeo = new THREE.CylinderGeometry(0.26, 0.26, 0.56, 10);
        lensGeo.rotateX(Math.PI / 2);
        lensGeo.rotateY(ang);
        lensGeo.translate(px - dz * off, 4.89, pz + dx * off);
        const arrow = (a: number, b: number, c: number, e: number) =>
          quadOnY(
            px + dx * a - dz * (off + b),
            pz + dz * a + dx * (off + b),
            px + dx * c - dz * (off + e),
            pz + dz * c + dx * (off + e),
            0.195,
            0.025,
          );
        const pointers = isLeft
          ? [arrow(1.68, -0.91, 0.97, 0.03), arrow(1.68, -0.91, 2.39, 0.03)]
          : [arrow(2.29, 0, 1.24, -1.17), arrow(2.29, 0, 1.24, 1.17)];
        const combo = mergeGeometries([norm(barGeo), norm(lensGeo), ...pointers], false)!;
        const vCount = combo.getAttribute("position").count;
        const cols = new Float32Array(vCount * 3);
        for (let k = 0; k < vCount; k++) {
          cols[k * 3] = 0.94;
          cols[k * 3 + 1] = 0.27;
          cols[k * 3 + 2] = 0.27;
        }
        combo.setAttribute("color", new THREE.BufferAttribute(cols, 3));
        sigParts.push(combo);
        sigEntries.push({ jid, axis: d % 2, isLeft, start: sigCursor, count: vCount });
        sigCursor += vCount;
      }
    }
  }
  const lampStart = sigCursor;
  for (const bulb of lampBulbParts)
    sigParts.push(setVertexColor(bulb, new THREE.Color(THEME_DAY.lampBulb)));
  const sigMerged = mergeGeometries(sigParts, false)!;
  const sigColorAttr = sigMerged.getAttribute("color") as THREE.BufferAttribute;
  group.add(new THREE.Mesh(sigMerged, new THREE.MeshBasicMaterial({ vertexColors: true })));

  if (metalParts.length) {
    const gm = new THREE.Mesh(
      mergeGeometries(metalParts, false)!,
      new THREE.MeshStandardMaterial({ color: 0x4f5f73, roughness: 0.42, metalness: 0.58 }),
    );
    gm.castShadow = true;
    gm.receiveShadow = true;
    group.add(gm);
  }

  let lampPoolMesh: THREE.Mesh | null = null;
  if (lampPoolParts.length) {
    lampPoolMesh = new THREE.Mesh(
      mergeGeometries(lampPoolParts, false)!,
      new THREE.MeshBasicMaterial({
        map: makeLampPoolTexture(),
        transparent: true,
        opacity: 0.65,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    lampPoolMesh.visible = false;
    group.add(lampPoolMesh);
  }

  // The same incident markers are used by recorded and live scenes.
  const incidentGroup = new THREE.Group();
  const incMap = new Map<string, { holder: THREE.Group; blinkMesh: THREE.Mesh }>();
  let incidentFocus: [number, number] | null = null;

  function ensureIncidentObj(inc: IncidentEvent): { holder: THREE.Group; blinkMesh: THREE.Mesh } | null {
    const key = `${inc.scope}:${inc.target}`;
    const existing = incMap.get(key);
    if (existing) return existing;
    const laneKey = inc.scope === "lane" ? inc.target : `${inc.target}_1`;
    const poly = polylines[laneKey];
    if (!poly || poly.points.length < 2) return null;
    const a = poly.points[0]!;
    const b = poly.points[poly.points.length - 1]!;
    const mx = (a[0] + b[0]) * 0.5;
    const mz = -(a[1] + b[1]) * 0.5;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const yaw = -Math.atan2(dx, dy);

    if (!incidentFocus) incidentFocus = [mx, mz];

    const holder = new THREE.Group();
    holder.position.set(mx, 0.04, mz);
    holder.rotation.y = yaw;

    const bodyParts: THREE.BufferGeometry[] = [];
    const blinkParts: THREE.BufferGeometry[] = [];
    if (inc.scope === "lane") {
      // Sculpted delivery box truck stalled strictly on lane 0 + striped barricades + cones
      const cargo = new THREE.BoxGeometry(2.35, 2.35, 5.2);
      cargo.translate(0, 1.58, 0.8);
      bodyParts.push(setVertexColor(norm(cargo), new THREE.Color(0xf1f5f9)));
      const cab = new THREE.BoxGeometry(2.15, 1.55, 1.9);
      cab.translate(0, 1.15, -2.7);
      bodyParts.push(setVertexColor(norm(cab), new THREE.Color(0xf39a33)));
      const wind = new THREE.BoxGeometry(2.0, 0.65, 0.14);
      wind.translate(0, 1.48, -3.65);
      bodyParts.push(setVertexColor(norm(wind), new THREE.Color(0x1e293b)));
      for (const wx of [-1.05, 1.05]) {
        for (const wz of [-2.5, 2.1]) {
          const wh = new THREE.BoxGeometry(0.32, 0.72, 0.78);
          wh.translate(wx, 0.36, wz);
          bodyParts.push(setVertexColor(norm(wh), new THREE.Color(0x1f2937)));
        }
      }
      const stripe = (
        x: number,
        y: number,
        z: number,
        w: number,
        h: number,
        d: number,
        tint: number,
      ) => {
        const part = new THREE.BoxGeometry(w, h, d);
        part.translate(x, y, z);
        bodyParts.push(setVertexColor(norm(part), new THREE.Color(tint)));
      };
      for (const side of [-1, 1]) {
        stripe(side * 1.18, 1.4, 0.8, 0.04, 0.45, 5.2, 0xde6926);
        stripe(side * 1.08, 1.46, -2.7, 0.05, 0.6, 1.48, 0x263947);
        stripe(side * 1.12, 2.76, 0.8, 0.11, 0.07, 5.2, 0x95a0a7);
      }
      for (let i = 0; i < 5; i++) stripe(0, 2.76, -1.37 + i * 1.06, 2.22, 0.04, 0.06, 0xb7c2c4);
      // Jersey barricades + traffic cones
      for (const bz of [-5.2, 5.2]) {
        const bar = new THREE.BoxGeometry(2.9, 0.88, 0.45);
        bar.translate(0, 0.44, bz);
        bodyParts.push(setVertexColor(norm(bar), new THREE.Color(0xf97316)));
        for (let i = -2; i <= 2; i++) {
          const band = new THREE.BoxGeometry(0.28, 0.84, 0.47);
          band.rotateZ(0.39);
          band.translate(i * 0.56, 0.44, bz);
          bodyParts.push(setVertexColor(norm(band), new THREE.Color(0xf8fafc)));
        }
      }
      for (const cz of [-7.5, 7.5]) {
        const cone = new THREE.ConeGeometry(0.36, 0.95, 8);
        cone.translate(-0.7, 0.48, cz);
        bodyParts.push(setVertexColor(norm(cone), new THREE.Color(0xf97316)));
      }
      // Flashing hazard beacons (2 Hz deterministic from simTimeSec)
      for (const hx of [-0.95, 0.95]) {
        for (const hz of [-3.62, 3.42]) {
          const bLight = new THREE.BoxGeometry(0.32, 0.24, 0.2);
          bLight.translate(hx, 0.82, hz);
          blinkParts.push(norm(bLight));
        }
      }
      const halo = new THREE.Mesh(
        new THREE.PlaneGeometry(3.15, 16.0),
        new THREE.MeshBasicMaterial({
          color: 0xdc2626,
          transparent: true,
          opacity: 0.34,
          depthWrite: false,
        }),
      );
      halo.rotation.x = -Math.PI / 2;
      halo.position.set(0, 0.015, 0);
      holder.add(halo);
    } else {
      // Type A exit bottleneck: utility work-zone van + cone line + pulsing red strip
      const van = new THREE.BoxGeometry(2.1, 1.9, 4.6);
      van.translate(2.8, 1.0, 0);
      bodyParts.push(setVertexColor(norm(van), new THREE.Color(0xfbbf24)));
      const sideGlass = new THREE.BoxGeometry(2.13, 0.64, 1.54);
      sideGlass.translate(2.8, 1.39, -1.43);
      bodyParts.push(setVertexColor(norm(sideGlass), new THREE.Color(0x243c48)));
      const windshield = new THREE.BoxGeometry(1.99, 0.7, 0.14);
      windshield.translate(2.8, 1.43, -2.3);
      bodyParts.push(setVertexColor(norm(windshield), new THREE.Color(0x243c48)));
      for (const side of [-1, 1]) {
        const trim = new THREE.BoxGeometry(0.08, 0.24, 4.52);
        trim.translate(2.8 + side * 1.05, 0.87, 0);
        bodyParts.push(setVertexColor(norm(trim), new THREE.Color(0xfbf5dc)));
        for (const wheel of [-1.51, 1.51]) {
          const tire = new THREE.CylinderGeometry(0.41, 0.41, 0.32, 10);
          tire.rotateZ(Math.PI / 2);
          tire.translate(2.8 + side * 0.98, 0.38, wheel);
          bodyParts.push(setVertexColor(norm(tire), new THREE.Color(0x242730)));
        }
      }
      for (const side of [-4.6, 4.6]) {
        for (let z = -6; z <= 6; z += 4) {
          const cone = new THREE.ConeGeometry(0.42, 1.15, 8);
          cone.translate(side, 0.58, z);
          bodyParts.push(setVertexColor(norm(cone), new THREE.Color(0xf97316)));
        }
      }
      const beacon = new THREE.SphereGeometry(0.35, 8, 6);
      beacon.translate(2.8, 2.25, 0);
      blinkParts.push(norm(beacon));
      const stripe = new THREE.Mesh(
        new THREE.PlaneGeometry(10.0, 18.0),
        new THREE.MeshBasicMaterial({
          color: 0xdc2626,
          transparent: true,
          opacity: 0.28,
          depthWrite: false,
        }),
      );
      stripe.rotation.x = -Math.PI / 2;
      stripe.position.set(0, 0.015, 0);
      holder.add(stripe);
    }

    const bodyMesh = new THREE.Mesh(
      mergeGeometries(bodyParts, false)!,
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.1 }),
    );
    // Transient events cannot be baked into the frozen district shadow map.
    bodyMesh.receiveShadow = true;
    holder.add(bodyMesh);

    const blinkMesh = new THREE.Mesh(
      mergeGeometries(blinkParts, false)!,
      new THREE.MeshBasicMaterial({ color: 0xffb703 }),
    );
    holder.add(blinkMesh);

    holder.visible = false;
    incidentGroup.add(holder);
    const entry = { holder, blinkMesh };
    incMap.set(key, entry);
    return entry;
  }
  for (const inc of incidents) ensureIncidentObj(inc);
  group.add(incidentGroup);

  const greenCol = new THREE.Color(0x00eaa2);
  const trackCol = new THREE.Color(0x444958);
  const yellowCol = new THREE.Color(0xf59e0b);
  const redCol = new THREE.Color(0xef4444);

  return {
    group,
    center: new THREE.Vector3(cx, 0, cz),
    spanX,
    spanZ,
    incidentFocus,
    junctionCenters,
    edgeCenters,
    applyTheme(dusk: boolean) {
      const t = dusk ? THEME_DUSK : THEME_DAY;
      groundMat.color.setHex(t.ground);
      streetFurniture.material.color.setHex(dusk ? 0x829bc0 : 0xffffff);
      plinthMat.color.setHex(dusk ? 0x5c6a7f : 0xffffff);
      asphaltMat.color.setHex(t.asphaltTint);
      sidewalkMat.color.setHex(t.sidewalkTint);
      paintRoads(t);
      roofMat.color.setHex(t.roofTint);
      parkMat.color.setHex(t.parkTint);
      waterMat.color.setHex(t.water);
      Object.values(facadeMats).forEach((m) => {
        m.color.setHex(t.facadeTint);
        m.emissiveIntensity = t.facadeEmissive;
      });
      const lampColor = new THREE.Color(t.lampBulb).multiplyScalar(1 + t.lampEmissive);
      for (let i = lampStart; i < sigColorAttr.count; i++)
        sigColorAttr.setXYZ(i, lampColor.r, lampColor.g, lampColor.b);
      sigColorAttr.needsUpdate = true;
      if (lampPoolMesh) lampPoolMesh.visible = dusk;
    },
    updateSignals(signals, simTimeSec) {
      const elapsed = simTimeSec % 5;
      for (const clock of clocks) {
        const state = signals[clock.jid];
        if (!state) continue;
        const [phase, age, chosen] = state;
        const lit =
          phase === chosen ? Math.floor((segments * (age + elapsed)) / (phase % 2 ? 30 : 45)) : 0;
        for (let i = 0; i < segments * 6; i++) {
          const col = i < lit * 6 ? greenCol : trackCol;
          sigColorAttr.setXYZ(clock.start + i, col.r, col.g, col.b);
        }
      }
      for (const item of sigEntries) {
        const s = signals[item.jid];
        if (!s) continue;
        const [phase, , chosen] = s;
        const target = item.axis * 2 + (item.isLeft ? 1 : 0);
        const isOn = phase === target;
        const changing = phase !== chosen;
        const col = !isOn ? redCol : !changing ? greenCol : elapsed < 2 ? yellowCol : redCol;
        for (let i = 0; i < item.count; i++) {
          const tint = i >= item.count - 12 && col === redCol ? trackCol : col;
          sigColorAttr.setXYZ(item.start + i, tint.r, tint.g, tint.b);
        }
      }
      sigColorAttr.needsUpdate = true;
    },
    updateHeat(links) {
      for (const [edgeId, range] of Object.entries(heatRanges)) {
        const row = links[edgeId];
        const level = row ? row[2] : 0;
        const col = level === 2 ? heatRed : level === 1 ? heatAmber : heatClear;
        const alpha = level === 2 ? 0.44 : level === 1 ? 0.3 : 0.0;
        for (let i = 0; i < range[1]; i++) {
          const stripe = i >= 6;
          heatColorAttr.setXYZW(
            range[0] + i,
            col.r,
            stripe ? 0.44 : col.g,
            col.b,
            stripe ? alpha * 1.55 : alpha,
          );
        }
      }
      heatColorAttr.needsUpdate = true;
    },
    updateIncidents(activeList, simTimeSec) {
      const blinkOn = Math.floor(simTimeSec * 4.0) % 2 === 0;
      for (const entry of incMap.values()) entry.holder.visible = false;
      for (const inc of activeList) {
        const entry = ensureIncidentObj(inc);
        if (entry && simTimeSec >= inc.startSec && simTimeSec <= inc.endSec) {
          entry.holder.visible = true;
          (entry.blinkMesh.material as THREE.MeshBasicMaterial).color.setHex(
            blinkOn ? 0xffb703 : 0x5c3400,
          );
        }
      }
    },
  };
}
