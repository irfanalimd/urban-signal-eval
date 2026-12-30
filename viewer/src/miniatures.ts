/** Batch static architectural details by material. Local dimensions are in SUMO metres. */
import * as THREE from "three";

export type Point = readonly [number, number];
const colors = new Map<number, THREE.Color>();
function color(hex: number) {
  if (!colors.has(hex)) colors.set(hex, new THREE.Color(hex));
  return colors.get(hex)!;
}

/** Hard edges between faces, shared vertices inside each face. No per-prop scene nodes. */
export class Masonry {
  private xyz: number[] = [];
  private rgb: number[] = [];
  private indices: number[] = [];

  private vertex(x: number, y: number, z: number, tint: THREE.Color, shade: number) {
    this.xyz.push(x, y, z);
    this.rgb.push(tint.r * shade, tint.g * shade, tint.b * shade);
  }

  /** Small sloped planes, with the same flat normals as the extruded details. */
  facet(vertices: readonly (readonly [number, number, number])[], hex: number, shade = 1) {
    const base = this.xyz.length / 3;
    for (const [x, y, z] of vertices) this.vertex(x, y, z, color(hex), shade);
    for (let i = 2; i < vertices.length; i++) this.indices.push(base, base + i - 1, base + i);
  }

  /** Extrude a clockwise footprint (in the X/Z plane). Leave the underside open. */
  prism(outline: Point[], bottom: number, height: number, hex: number, inset = 0) {
    let cx = 0,
      cz = 0;
    for (const [x, z] of outline) {
      cx += x;
      cz += z;
    }
    cx /= outline.length;
    cz /= outline.length;
    const y = bottom + height;
    const tint = color(hex);
    let base = this.xyz.length / 3;
    for (let i = 0; i < outline.length; i++) {
      const [x, z] = outline[i]!;
      this.vertex(x + (cx - x) * inset, y, z + (cz - z) * inset, tint, 1);
      if (i > 1) this.indices.push(base, base + i, base + i - 1);
    }
    if (!height) return;
    for (let i = 0; i < outline.length; i++) {
      const [a, b] = outline[i]!,
        [x, z] = outline[(i + 1) % outline.length]!;
      base = this.xyz.length / 3;
      this.vertex(a, bottom, b, tint, 0.53);
      this.vertex(a + (cx - a) * inset, y, b + (cz - b) * inset, tint, 0.98);
      this.vertex(x + (cx - x) * inset, y, z + (cz - z) * inset, tint, 0.98);
      this.vertex(x, bottom, z, tint, 0.53);
      this.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }

  box(x: number, y: number, z: number, w: number, h: number, d: number, tint: number, cut = 0) {
    const l = x - w / 2,
      r = x + w / 2,
      t = z - d / 2,
      b = z + d / 2;
    const c = Math.min(cut, w * 0.45, d * 0.45);
    this.prism(
      c
        ? [
            [l + c, t],
            [r - c, t],
            [r, t + c],
            [r, b - c],
            [r - c, b],
            [l + c, b],
            [l, b - c],
            [l, t + c],
          ]
        : [
            [l, t],
            [r, t],
            [r, b],
            [l, b],
          ],
      y,
      h,
      tint,
    );
  }

  line(a: Point, b: Point, width: number, y: number, h: number, tint: number) {
    const dx = b[0] - a[0],
      dz = b[1] - a[1];
    const s = width / (2 * Math.hypot(dx, dz));
    if (!Number.isFinite(s)) return;
    const u = -dz * s,
      v = dx * s;
    this.prism(
      [
        [a[0] - u, a[1] - v],
        [b[0] - u, b[1] - v],
        [b[0] + u, b[1] + v],
        [a[0] + u, a[1] + v],
      ],
      y,
      h,
      tint,
    );
  }

  round(x: number, y: number, z: number, rx: number, rz: number, h: number, tint: number, n = 12) {
    this.prism(
      Array.from({ length: n }, (_, i) => {
        const a = (i * Math.PI * 2) / n;
        return [x + Math.cos(a) * rx, z + Math.sin(a) * rz];
      }),
      y,
      h,
      tint,
    );
  }

  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(this.xyz, 3));
    g.setAttribute("color", new THREE.Float32BufferAttribute(this.rgb, 3));
    g.setIndex(this.indices);
    g.computeVertexNormals();
    return g;
  }

  mount(parent: THREE.Group) {
    const mesh = new THREE.Mesh(
      this.geometry(),
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.83,
      }),
    );
    mesh.castShadow = mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }
}

/** A soft penumbra at each footing where skylight is occluded, rendered in one pass.
 * Each pad has a dark inset, fading through two nested rings to transparent. */
export class Grounding {
  private xyz: number[] = [];
  private rgba: number[] = [];
  private indices: number[] = [];

  shade(x: number, y: number, z: number, w: number, d: number, blur: number, opacity = 0.46) {
    const b = this.xyz.length / 3;
    for (let i = 0; i < 3; i++) {
      const offset = i === 0 ? -0.16 : i === 1 ? blur * 0.26 : blur;
      const a = w / 2 + offset,
        h = d / 2 + offset;
      for (const [sx, sz] of [
        [-1, -1],
        [-1, 1],
        [1, 1],
        [1, -1],
      ] as const) {
        this.xyz.push(x + sx * a, y, z + sz * h);
        this.rgba.push(0.012, 0.016, 0.026, i === 0 ? opacity : i === 1 ? opacity * 0.5 : 0);
      }
      if (!i) this.indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
      else
        for (let j = 0; j < 4; j++) {
          const k = b + 4 * i + j,
            l = b + 4 * i + ((j + 1) % 4);
          this.indices.push(k, l, l - 4, k, l - 4, k - 4);
        }
    }
  }

  mount(group: THREE.Group) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.xyz, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(this.rgba, 4));
    geometry.setIndex(this.indices);
    const mesh = new THREE.Mesh(
      geometry,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        depthWrite: false,
      }),
    );
    mesh.renderOrder = -1;
    group.add(mesh);
  }
}

/** Chamfered walnut display base, brass pinstripe and a recessed charcoal foot. */
export function museumBase(cx: number, cz: number, w: number, d: number) {
  const stone = new Masonry();
  stone.box(cx, -18.5, cz, w + 27, 5.8, d + 27, 0x252a32, 4);
  stone.box(cx, -15.75, cz, w + 36, 1.7, d + 36, 0x492e21, 7);
  stone.box(cx, -14.1, cz, w + 35, 9, d + 35, 0x815437, 6.5);
  stone.box(cx, -5.3, cz, w + 35.3, 1.05, d + 35.3, 0xdba967, 6.6);
  stone.box(cx, -4.3, cz, w + 35, 1.1, d + 35, 0x46382d, 6.5);
  stone.box(cx, -3.3, cz, w + 34, 2.35, d + 34, 0x344550, 6.3);
  stone.box(cx, -1.0, cz, w + 26, 0.83, d + 26, 0x637364, 2);
  return stone;
}
