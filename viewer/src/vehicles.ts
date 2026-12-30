import * as THREE from "three";
import { Masonry } from "./miniatures.js";
import type { InterpolatedPose } from "./interp.js";
import { makeHeadlightBeamTexture } from "./materials.js";

// Curated realistic automotive fleet palette (clearcoat metallic tones)
const CAR_TONES = [
  0xf1f5f9, // pearl white
  0xcbd5e1, // liquid silver
  0x64748b, // titanium gray
  0x3b5b7c, // midnight steel blue
  0x9c856b, // warm bronze
];
const MAX_CARS = 1200;
const MAX_BUSES = 128;
const MAX_EMERG = 32;
const MAX_AO = MAX_CARS + MAX_BUSES + MAX_EMERG;

/** Bodywork lofted through bevelled plan sections. Local forward is -Z. */
type Section = readonly [height: number, width: number, front: number, rear: number, corner: number];

function hull(body: Masonry, sections: Section[], color: number) {
  const rings = sections.map(([y, w, f, r, c]) => {
    const a = w / 2;
    return [
      [-a + c, y, f],
      [a - c, y, f],
      [a, y, f + c],
      [a, y, r - c],
      [a - c, y, r],
      [-a + c, y, r],
      [-a, y, r - c],
      [-a, y, f + c],
    ] as const;
  });
  for (let k = 1; k < rings.length; k++) {
    const lo = rings[k - 1]!,
      hi = rings[k]!;
    for (let i = 0; i < 8; i++) {
      const j = (i + 1) % 8;
      body.facet([lo[i]!, hi[i]!, hi[j]!, lo[j]!], color);
    }
  }
  body.facet([...rings.at(-1)!].reverse(), color);
}

function wheels(body: Masonry, track: number, r: number, axles: number[]) {
  for (const side of [-1, 1])
    for (const axle of axles) {
      const ring = Array.from({ length: 8 }, (_, i) => {
        const a = i * Math.PI * 0.25;
        return [side * track, r + r * Math.cos(a), axle + side * r * Math.sin(a)] as const;
      });
      body.facet(ring, 0x121823);
      for (let i = 0; i < 8; i++) {
        const a = ring[i]!,
          b = ring[(i + 1) % 8]!;
        body.facet([a, [a[0] - side * 0.21, a[1], a[2]], [b[0] - side * 0.21, b[1], b[2]], b], 0x151820);
      }
    }
}

function buildCarBodyGeo() {
  const body = new Masonry();
  hull(
    body,
    [
      [0.19, 1.77, -2.32, 2.32, 0.24],
      [0.58, 1.94, -2.48, 2.45, 0.22],
      [0.88, 1.84, -2.32, 2.35, 0.27],
    ],
    0xffffff,
  );
  hull(
    body,
    [
      [1.39, 1.49, -0.61, 1.18, 0.17],
      [1.48, 1.39, -0.52, 1.1, 0.17],
    ],
    0xffffff,
  );
  for (const side of [-1, 1]) {
    body.box(side * 0.82, 0.87, 0.14, 0.12, 0.54, 0.13, 0xe4e8ed);
    body.box(side * 0.98, 0.92, -0.82, 0.21, 0.12, 0.26, 0xe4e8ed);
  }
  return body.geometry();
}

function buildCarGlassAndTrimGeo() {
  const trim = new Masonry();
  hull(
    trim,
    [
      [0.865, 1.79, -1.43, 1.9, 0.21],
      [1.4, 1.48, -0.59, 1.17, 0.16],
    ],
    0x253747,
  );
  trim.box(0, 0.36, -2.46, 1.06, 0.19, 0.08, 0x1b2229);
  trim.box(0, 0.27, 2.39, 1.2, 0.15, 0.12, 0x151a21);
  for (const s of [-1, 1]) trim.box(s * 0.6, 0.61, -2.39, 0.48, 0.19, 0.21, 0xfff6d7);
  wheels(trim, 0.98, 0.355, [-1.56, 1.46]);
  return trim.geometry();
}

function buildBusBodyGeo() {
  const bus = new Masonry();
  hull(
    bus,
    [
      [0.22, 2.46, -5.6, 5.6, 0.19],
      [0.74, 2.56, -5.71, 5.71, 0.19],
      [2.74, 2.52, -5.69, 5.69, 0.19],
      [2.93, 2.36, -5.52, 5.52, 0.21],
    ],
    0x0087d4,
  );
  bus.box(0, 1.22, 0, 2.58, 1.1, 10.74, 0x1b3042);
  bus.box(0, 1.12, -5.67, 2.27, 1.45, 0.15, 0x19283b);
  for (const side of [-1, 1]) {
    bus.box(side * 1.289, 0.9, 0, 0.045, 0.25, 10.84, 0x98e1ef);
    for (let i = -4; i <= 4; i++) bus.box(side * 1.298, 1.21, i * 1.23, 0.04, 1.2, 0.075, 0x436278);
    bus.box(side * 1.068, 2.935, 0, 0.19, 0.028, 10.64, 0x4cccf4);
    bus.box(side * 0.98, 0.63, -5.68, 0.32, 0.21, 0.11, 0xffedc8);
    bus.box(side * 0.98, 0.63, 5.68, 0.32, 0.54, 0.11, 0xdb382b);
    const z = side * 3.54;
    bus.box(0, 2.93, z, 1.72, 0.22, 1.98, 0x69b6cf, 0.19);
    for (let i = -2; i <= 2; i++) bus.box(0, 3.15, z + i * 0.29, 1.35, 0.05, 0.11, 0x3c789c);
  }
  wheels(bus, 1.32, 0.44, [-3.61, 2.1, 3.45]);
  return bus.geometry();
}

function buildAmbBodyGeo() {
  const amb = new Masonry();
  hull(
    amb,
    [
      [0.22, 2.1, -3.09, -0.87, 0.23],
      [1.23, 2.17, -3.21, -0.87, 0.2],
    ],
    0xe8f1fa,
  );
  hull(
    amb,
    [
      [1.2, 2.14, -2.63, -1, 0.17],
      [2.03, 2.02, -2.1, -1, 0.16],
    ],
    0x18324a,
  );
  amb.box(0, 2.03, -1.51, 2.05, 0.18, 1.33, 0xf8fafc, 0.14);
  amb.box(0, 0.32, 1, 2.38, 2.13, 4.44, 0xf8fafc, 0.15);
  amb.box(0, 1.05, 1.01, 2.42, 0.35, 4.48, 0xd2292e, 0.13);
  amb.box(0, 2.45, 1.18, 1.76, 0.042, 0.52, 0xc91e33);
  amb.box(0, 2.45, 1.18, 0.52, 0.042, 1.76, 0xc91e33);
  for (const s of [-1, 1]) {
    amb.box(s * 0.54, 1.61, 3.19, 0.82, 0.51, 0.11, 0x283947);
    amb.box(s * 0.78, 0.81, -3.14, 0.41, 0.28, 0.17, 0xffe5b5);
    amb.box(s * 1.09, 0.87, -2.11, 0.05, 0.32, 1.75, 0xdb2335);
  }
  wheels(amb, 1.21, 0.41, [-2.29, 1.84]);
  return amb.geometry();
}

function makeBadgeTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 3 * 96;
  const ctx = canvas.getContext("2d")!;
  for (const [i, label] of ["30", "42", "54"].entries()) {
    ctx.fillStyle = "#fcfdff";
    ctx.fillRect(0, i * 96, 128, 96);
    ctx.fillStyle = "#0a1e2b";
    ctx.font = "bold 84px monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, 64, i * 96 + 53);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Roof placards share a single atlas and one draw call, even in a mixed fleet. */
function buildBadges() {
  const geo = new THREE.BufferGeometry();
  const positions = new THREE.BufferAttribute(new Float32Array(12 * MAX_BUSES), 3);
  const uvs = new THREE.BufferAttribute(new Float32Array(8 * MAX_BUSES), 2);
  geo.setAttribute("position", positions.setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("uv", uvs.setUsage(THREE.DynamicDrawUsage));
  const indices: number[] = [];
  for (let i = 0; i < MAX_BUSES; i++) {
    const n = i * 4;
    indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
  }
  geo.setIndex(indices);
  const tile = new THREE.Mesh(
    geo,
    new THREE.MeshBasicMaterial({ map: makeBadgeTexture(), toneMapped: false }),
  );
  tile.frustumCulled = false;
  geo.setDrawRange(0, 0);
  return {
    tile,
    place(i: number, x: number, z: number, row: number) {
      for (let j = 0; j < 4; j++) {
        const u = Number(j > 1),
          v = Number(j === 1 || j === 2);
        positions.setXYZ(i * 4 + j, x + (u - 0.5) * 2.38, 3.1, z + (v - 0.5) * 1.88);
        uvs.setXY(i * 4 + j, u, 1 - (row + 0.06 + v * 0.88) / 3);
      }
    },
    update(count: number) {
      geo.setDrawRange(0, count * 6);
      positions.needsUpdate = uvs.needsUpdate = true;
    },
  };
}

/** SUMO reports the midpoint of the front bumper. Mesh origins are at the wheelbase center. */
export function vehicleCenter(p: InterpolatedPose): [number, number] {
  const half = p.classByte === 20 ? 3.25 : p.classByte >= 10 && p.classByte <= 12 ? 5.75 : 2.5;
  return [p.xThree + Math.sin(p.yawRad) * half, p.zThree + Math.cos(p.yawRad) * half];
}

function makeAoTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d")!;
  const grad = ctx.createRadialGradient(32, 32, 8, 32, 32, 30);
  grad.addColorStop(0, "rgba(0,0,0,0.56)");
  grad.addColorStop(0.65, "rgba(0,0,0,0.26)");
  grad.addColorStop(1, "rgba(0,0,0,0.0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(canvas);
}

/** Manages all instanced vehicles + unified contact-AO pool + deterministic strobes (<= 12 draw calls). */
export class VehicleFleet {
  readonly group = new THREE.Group();
  private sharedAo: THREE.InstancedMesh;
  private carBody: THREE.InstancedMesh;
  private carGlass: THREE.InstancedMesh;
  private carBrakes: THREE.InstancedMesh;
  private carBeams: THREE.InstancedMesh;
  private busBody: THREE.InstancedMesh;
  private busBadges = buildBadges();
  private ambBody: THREE.InstancedMesh;
  private ambRed: THREE.InstancedMesh;
  private ambBlue: THREE.InstancedMesh;
  private ambHalo: THREE.InstancedMesh;
  private dummy = new THREE.Object3D();
  private color = new THREE.Color();
  private brakeOn = new THREE.Color(0xff2b2b);
  private brakeOff = new THREE.Color(0x3a1414);
  private redOn = new THREE.Color(0xff2424);
  private blueOn = new THREE.Color(0x2563eb);
  private strobeOff = new THREE.Color(0x1f2937);

  constructor() {
    const aoQuad = new THREE.PlaneGeometry(1, 1);
    aoQuad.rotateX(-Math.PI / 2);
    this.sharedAo = new THREE.InstancedMesh(
      aoQuad,
      new THREE.MeshBasicMaterial({
        map: makeAoTexture(),
        transparent: true,
        depthWrite: false,
        opacity: 0.78,
      }),
      MAX_AO,
    );

    // Reflective automotive paint samples the procedural studio environment
    this.carBody = new THREE.InstancedMesh(
      buildCarBodyGeo(),
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.28,
        metalness: 0.24,
        envMapIntensity: 1.3,
      }),
      MAX_CARS,
    );
    this.carGlass = new THREE.InstancedMesh(
      buildCarGlassAndTrimGeo(),
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.16,
        metalness: 0.48,
        envMapIntensity: 1.4,
      }),
      MAX_CARS,
    );
    const brakeGeo = new THREE.BoxGeometry(1.62, 0.17, 0.2);
    brakeGeo.translate(0, 0.69, 2.4);
    this.carBrakes = new THREE.InstancedMesh(
      brakeGeo,
      new THREE.MeshBasicMaterial({ color: 0xffffff }),
      MAX_CARS,
    );
    // Road-level twin headlight beams
    const beamQuad = new THREE.PlaneGeometry(4.4, 11.2);
    beamQuad.rotateX(-Math.PI / 2);
    beamQuad.translate(0, 0.036, -7.4);
    this.carBeams = new THREE.InstancedMesh(
      beamQuad,
      new THREE.MeshBasicMaterial({
        map: makeHeadlightBeamTexture(),
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
      MAX_CARS,
    );

    // BRT Coach Buses (11.5 m) with wrap-around panoramic glass
    this.busBody = new THREE.InstancedMesh(
      buildBusBodyGeo(),
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.32,
        metalness: 0.18,
        envMapIntensity: 1.2,
      }),
      MAX_BUSES,
    );
    this.group.add(this.busBadges.tile);

    // Emergency Ambulances (6.5 m)
    this.ambBody = new THREE.InstancedMesh(
      buildAmbBodyGeo(),
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.25,
        metalness: 0.18,
        envMapIntensity: 1.25,
      }),
      MAX_EMERG,
    );
    const redBar = new THREE.BoxGeometry(1.07, 0.32, 0.64);
    redBar.translate(-0.54, 2.6, -0.75);
    this.ambRed = new THREE.InstancedMesh(
      redBar,
      new THREE.MeshBasicMaterial({ color: 0xffffff }),
      MAX_EMERG,
    );
    const blueBar = new THREE.BoxGeometry(1.07, 0.32, 0.64);
    blueBar.translate(0.54, 2.6, -0.75);
    this.ambBlue = new THREE.InstancedMesh(
      blueBar,
      new THREE.MeshBasicMaterial({ color: 0xffffff }),
      MAX_EMERG,
    );
    const halo = new THREE.RingGeometry(2.7, 6.3, 36, 4);
    const rgba = [];
    for (const alpha of [0.04, 0.14, 0.84, 0.14, 0]) {
      for (let j = 0; j <= 36; j++) rgba.push(1, 0.034, 0.039, alpha);
    }
    halo.setAttribute("color", new THREE.Float32BufferAttribute(rgba, 4));
    halo.rotateX(-Math.PI / 2);
    this.ambHalo = new THREE.InstancedMesh(
      halo,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
      MAX_EMERG,
    );

    for (const mesh of [
      this.sharedAo,
      this.ambHalo,
      this.carBeams,
      this.carBody,
      this.carGlass,
      this.carBrakes,
      this.busBody,
      this.ambBody,
      this.ambRed,
      this.ambBlue,
    ]) {
      mesh.count = 0;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      this.group.add(mesh);
    }
    this.carBeams.visible = false;
  }

  setDusk(dusk: boolean) {
    (this.carBeams.material as THREE.MeshBasicMaterial).opacity = dusk ? 0.88 : 0.0;
    this.carBeams.visible = dusk;
    (this.ambHalo.material as THREE.MeshBasicMaterial).opacity = dusk ? 1.0 : 0.86;
    this.brakeOn.setHex(dusk ? 0xff4545 : 0xff2b2b);
    this.brakeOff.setHex(dusk ? 0x7d1d1d : 0x3a1414);
  }

  update(poses: readonly InterpolatedPose[], simTimeSec: number) {
    let nc = 0,
      nb = 0,
      ne = 0,
      nao = 0;
    const strobeFlip = Math.floor(simTimeSec * 5.0) % 2 === 0;
    const d = this.dummy;

    for (const p of poses) {
      const [x, z] = vehicleCenter(p);
      if (p.classByte === 20) {
        if (ne >= MAX_EMERG) continue;
        d.position.set(x, 0.04, z);
        d.rotation.set(0, p.yawRad, 0);
        d.scale.set(1, 1, 1);
        d.updateMatrix();
        this.ambBody.setMatrixAt(ne, d.matrix);
        this.ambRed.setMatrixAt(ne, d.matrix);
        this.ambBlue.setMatrixAt(ne, d.matrix);
        this.ambRed.setColorAt(ne, strobeFlip ? this.redOn : this.strobeOff);
        this.ambBlue.setColorAt(ne, strobeFlip ? this.strobeOff : this.blueOn);

        d.position.set(x, 0.03, z);
        d.scale.set(3.5, 1, 7.6);
        d.updateMatrix();
        this.sharedAo.setMatrixAt(nao++, d.matrix);

        const pulse = 1.0 + 0.14 * Math.sin(simTimeSec * Math.PI * 5.0);
        d.position.set(x, 0.033, z);
        d.scale.set(pulse, 1, pulse);
        d.updateMatrix();
        this.ambHalo.setMatrixAt(ne, d.matrix);
        ne++;
      } else if (p.classByte >= 10 && p.classByte <= 12) {
        if (nb >= MAX_BUSES) continue;
        d.position.set(x, 0.04, z);
        d.rotation.set(0, p.yawRad, 0);
        d.scale.set(1, 1, 1);
        d.updateMatrix();
        this.busBody.setMatrixAt(nb, d.matrix);
        this.busBadges.place(nb, x, z, p.classByte - 10);
        d.position.set(x, 0.03, z);
        d.scale.set(3.9, 1, 12.8);
        d.updateMatrix();
        this.sharedAo.setMatrixAt(nao++, d.matrix);
        nb++;
      } else {
        if (nc >= MAX_CARS) continue;
        d.position.set(x, 0.04, z);
        d.rotation.set(0, p.yawRad, 0);
        d.scale.set(1, 1, 1);
        d.updateMatrix();
        this.carBody.setMatrixAt(nc, d.matrix);
        this.carGlass.setMatrixAt(nc, d.matrix);
        this.carBrakes.setMatrixAt(nc, d.matrix);
        this.carBeams.setMatrixAt(nc, d.matrix);
        this.color.setHex(CAR_TONES[p.classByte % CAR_TONES.length]!);
        this.carBody.setColorAt(nc, this.color);
        this.carBrakes.setColorAt(nc, p.braking ? this.brakeOn : this.brakeOff);

        d.position.set(x, 0.03, z);
        d.scale.set(3.0, 1, 5.9);
        d.updateMatrix();
        this.sharedAo.setMatrixAt(nao++, d.matrix);
        nc++;
      }
    }

    this.sharedAo.count = nao;
    this.carBody.count = this.carGlass.count = this.carBrakes.count = this.carBeams.count = nc;
    this.busBody.count = nb;
    this.busBadges.update(nb);
    this.ambBody.count = this.ambRed.count = this.ambBlue.count = this.ambHalo.count = ne;

    for (const mesh of [
      this.sharedAo,
      this.carBody,
      this.carGlass,
      this.carBrakes,
      this.carBeams,
      this.busBody,
      this.ambBody,
      this.ambRed,
      this.ambBlue,
      this.ambHalo,
    ]) {
      if (!mesh.count) continue;
      const matrix = mesh.instanceMatrix;
      matrix.clearUpdateRanges();
      matrix.addUpdateRange(0, mesh.count * 16);
      matrix.needsUpdate = true;
      const colors = mesh.instanceColor;
      if (colors) {
        colors.clearUpdateRanges();
        colors.addUpdateRange(0, mesh.count * 3);
        colors.needsUpdate = true;
      }
    }
  }
}
