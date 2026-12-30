import * as THREE from "three";
import { makeRng } from "./materials.js";
import { Masonry, type Grounding, type Point } from "./miniatures.js";

/** Sympathetic seasonal variation without randomized geometry or per-tree draw calls. */
export function nursery(parent: THREE.Group, contact: Grounding) {
  const specimens: Array<{ matrix: THREE.Matrix4; color: THREE.Color; pine: boolean }> = [];
  const palette = [0x467459, 0x789354, 0x688b53, 0x397462, 0x648256, 0x829b53, 0x598057, 0x93a45d];
  const autumn = [0xb9804b, 0xc99849, 0xc47348];
  function tree(x: number, z: number, scale: number, seed: number, base = 0.18) {
    const rng = makeRng((Math.floor(x * 37 + z * 73) + seed * 31) >>> 0);
    const pine = rng() < 0.19;
    const tint = pine ? 0x306757 : rng() < 0.075 ? autumn[seed % 3]! : palette[seed % palette.length]!;
    const matrix = new THREE.Matrix4()
      .makeRotationY(rng() * Math.PI * 2)
      .scale(new THREE.Vector3(scale, scale * (0.88 + rng() * 0.38), scale * (0.85 + rng() * 0.3)))
      .setPosition(x, base, z);
    specimens.push({ matrix, color: new THREE.Color(tint), pine });
    contact.shade(x, base + 0.016, z, scale * 1.8, scale * 1.8, scale * 2.6, 0.5);
  }

  function mount() {
    for (const pine of [false, true]) {
      const wood = new Masonry();
      wood.box(0, 0, 0, 0.54, 2.8, 0.54, 0x86523e);
      const rng = makeRng(pine ? 772 : 199);
      const ring = (cx: number, cz: number, r: number, n: number) =>
        Array.from({ length: n }, (_, i): Point => {
          const a = (i * Math.PI * 2) / n;
          const radius = r * (0.9 + rng() * 0.12);
          return [cx + Math.cos(a) * radius, cz + Math.sin(a) * radius];
        });
      if (pine) {
        wood.prism(ring(0, 0, 2.3, 8), 1.4, 4.3, 0xadbeb3, 0.94);
        wood.prism(ring(0, 0, 1.9, 7), 3.2, 4.8, 0xe1e6d8, 0.98);
        wood.prism(ring(0, 0, 1.35, 6), 5.8, 3.8, 0xfffcdc, 0.99);
      } else {
        // Joined, staggered rings create a watertight faceted crown at all zoom levels.
        const n = 8;
        const rings = [
          [1.85, 1.5],
          [3.25, 3.18],
          [5.8, 2.64],
          [7.35, 1.14],
        ].map(([h, r], k) =>
          Array.from({ length: n }, (_, i) => {
            const a = (i * Math.PI * 2) / n + k * 0.39;
            const radius = r! * (0.82 + rng() * 0.35);
            return [Math.cos(a) * radius, h! + rng() * 0.72, Math.sin(a) * radius] as const;
          }),
        );
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          for (let k = 1; k < rings.length; k++) {
            const lower = rings[k - 1]!,
              upper = rings[k]!;
            const shade = [0, 0.62, 0.92, 1][k]!;
            wood.facet([lower[i]!, upper[i]!, lower[j]!], 0xf3f5e5, shade);
            wood.facet([lower[j]!, upper[i]!, upper[j]!], 0xfffce0, shade);
          }
          wood.facet([rings[3]![i]!, [0, 8.24, 0], rings[3]![j]!], 0xfffce0);
        }
      }
      const batch = specimens.filter((s) => s.pine === pine);
      if (!batch.length) continue;
      const mesh = new THREE.InstancedMesh(
        wood.geometry(),
        new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96 }),
        batch.length,
      );
      batch.forEach(({ matrix, color }, i) => {
        mesh.setMatrixAt(i, matrix);
        mesh.setColorAt(i, color);
      });
      mesh.castShadow = mesh.receiveShadow = true;
      parent.add(mesh);
    }
  }
  return { tree, mount };
}

type Plant = ReturnType<typeof nursery>["tree"];

/** Perimeter civic uses in the space beyond the last developable city blocks.
 * Every footprint is inset from the external approaches; no traffic geometry is touched. */
export function landscape(
  site: Masonry,
  tree: Plant,
  contact: Grounding,
  xs: number[],
  ys: number[],
  build: (x: number, z: number, w: number, d: number, h: number, arch: number, seed: number) => void,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
) {
  const rng = makeRng(41328);
  const sand = 0xd1c397,
    limestone = 0xe2dbc6,
    steel = 0x425968;
  const box = site.box.bind(site);
  function curve(points: Point[], width: number, y: number, tint: number) {
    const spline = new THREE.SplineCurve(points.map(([x, z]) => new THREE.Vector2(x, z)));
    const seq = spline.getPoints(36);
    for (let i = 1; i < seq.length; i++) {
      const a = seq[i - 1]!,
        b = seq[i]!;
      site.line([a.x, a.y], [b.x, b.y], width, y, 0, tint);
      site.round(a.x, y, a.y, width * 0.5, width * 0.5, 0, tint, 6);
    }
  }
  function pond(x: number, z: number, w: number, d: number, seed: number) {
    const rx = w * 0.37,
      rz = d * 0.32;
    const rim: Point[] = [];
    for (let k = 0; k < 36; k++) {
      const a = (k * Math.PI) / 18;
      const r = 1 + 0.09 * Math.sin(3 * a + seed) + 0.035 * Math.sin(5 * a + seed * 0.5);
      rim.push([Math.cos(a) * r * rx, Math.sin(a) * r * rz]);
    }
    const pool = (s: number, y: number, tint: number) => {
      site.prism(
        rim.map(([u, v]) => [x + u * s, z + v * s]),
        y,
        0,
        tint,
      );
    };
    pool(1.15, 0.02, sand);
    pool(1.065, 0.04, 0x588467);
    pool(1, 0.06, 0x489b92);
    pool(0.9, 0.08, 0x227c83);
    pool(0.68, 0.1, 0x216c7b);
    const islandX = x - rx * 0.36;
    site.round(islandX, 0.12, z, rx * 0.25, rz * 0.34, 0.6, 0x779359);
    for (let i = 0; i < 5; i++)
      tree(
        islandX + (rng() - 0.5) * rx * 0.34,
        z + (rng() - 0.5) * rz * 0.47,
        1 + rng() * 0.75,
        seed + i,
        0.72,
      );
    for (let i = 0; i < 32; i++) {
      const u = rng() - 0.5,
        v = rng() - 0.5;
      box(x + u * rx * 1.4, 0.13, z + v * rz * 1.35, 0.8 + rng() * 3, 0, 0.28, 0x71b6ab);
    }
    // Promenade and footbridge with timber planks, handrails, and masonry supports.
    const bridgeX = x + rx * 0.46;
    const span = rz * 2.34;
    box(bridgeX, 0.16, z, 5.2, 1.35, span, 0xa36a41);
    for (const sign of [-1, 1]) {
      const rail = bridgeX + sign * 2.32;
      box(rail, 2.46, z, 0.36, 0.24, span, 0x81502e);
      for (let dz = -span / 2; dz <= span / 2; dz += 4.2)
        box(rail, 1.48, z + dz, 0.32, 1, 0.32, 0x604130);
    }
    for (let dz = -span / 2; dz < span / 2; dz += 1.22)
      box(bridgeX, 1.515, z + dz, 4.5, 0, 0.12, 0x774e38);
    for (let i = 0; i < 55; i++) {
      const a = rng() * 2 * Math.PI,
        rr = 0.96 + rng() * 0.25;
      const tx = x + Math.cos(a) * w * 0.417 * rr,
        tz = z + Math.sin(a) * d * 0.41 * rr;
      if (Math.abs(tx - bridgeX) < 4 || Math.abs(tx - x) > w * 0.47 || Math.abs(tz - z) > d * 0.47)
        continue;
      tree(tx, tz, 0.86 + rng() * 1.23, seed + i, -0.038);
    }
  }

  function stadium(x: number, z: number, w: number, d: number) {
    const span = Math.min(w * 0.82, 114),
      width = Math.min(d * 0.66, 62);
    const r = width * 0.5,
      straight = span / 2 - r;
    const course = (radius: number, y: number, tint: number) => {
      const shape: Point[] = [];
      for (const side of [1, -1])
        for (let i = 0; i <= 28; i++) {
          const a = (i * Math.PI) / 28;
          shape.push([x + side * (straight + Math.sin(a) * radius), z - side * Math.cos(a) * radius]);
        }
      site.prism(shape, y, 0, tint);
    };
    course(r + 1.6, 0.015, limestone);
    course(r, 0.04, 0xb35d49);
    for (let i = 1; i <= 4; i++) {
      course(r - 1.35 * i, 0.05 + i * 0.04, 0xddb392);
      course(r - 1.35 * i - 0.22, 0.07 + i * 0.04, 0xb35d49);
    }
    course(r - 7, 0.255, 0x4d865b);
    const pitchX = span * 0.59,
      pitchZ = width * 0.55;
    for (let i = 0; i < 10; i += 2)
      box(x + (pitchX * (i - 4.5)) / 10, 0.275, z, pitchX / 10, 0, pitchZ, 0x649862);
    for (const s of [-1, 1]) {
      box(x + (s * pitchX) / 2, 0.31, z, 0.36, 0, pitchZ, limestone);
      box(x, 0.31, z + (s * pitchZ) / 2, pitchX, 0, 0.36, limestone);
      box(x + s * (pitchX / 2 - 4), 0.31, z, 8.2, 0, 13.4, limestone);
      box(x + s * (pitchX / 2 - 4), 0.33, z, 7.5, 0, 12.7, 0x629165);
      box(x + s * (pitchX / 2 + 0.9), 0.31, z, 1.7, 1.5, 5.6, limestone);
    }
    site.round(x, 0.31, z, 5.8, 5.8, 0, limestone, 24);
    site.round(x, 0.33, z, 5.4, 5.4, 0, 0x50875a, 24);
    box(x, 0.35, z, 0.33, 0, pitchZ, limestone);
    for (let i = 0; i < 6; i++)
      box(x, 0, z + r + 4 + i * 1.35, span * 0.51, 0.7 + i * 0.78, 1.38, i % 2 ? 0xe2dbc6 : 0x8697a2);
    for (const s of [-1, 1])
      for (const t of [-1, 1]) {
        const tx = x + s * span * 0.43,
          tz = z + t * r;
        box(tx, 0, tz, 0.52, 12, 0.52, steel);
        box(tx, 11.6, tz, 3.5, 1.7, 0.68, limestone);
      }
    for (let i = 0; i < 18; i++)
      tree(x + (i / 18 - 0.47) * w, z - r - 7 - rng() * 4, 0.9 + rng() * 0.45, i, -0.038);
  }

  function gardens(x: number, z: number, w: number, d: number, seed: number, allotment = false) {
    const wide = w > d;
    const across = wide ? w : d,
      deep = wide ? d : w;
    const plant = (u: number, v: number, s: number, i: number) =>
      tree(x + (wide ? u : v), z + (wide ? v : u), s, i, -0.038);
    const bed = (u: number, v: number, y: number, a: number, b: number, h: number, tint: number) =>
      box(x + (wide ? u : v), y, z + (wide ? v : u), wide ? a : b, h, wide ? b : a, tint);
    const path: Point[] = [];
    for (let i = 0; i <= 6; i++) {
      const u = across * (i / 6 - 0.5),
        v = Math.sin(i * 1.4 + seed) * deep * 0.18;
      path.push([x + (wide ? u : v), z + (wide ? v : u)]);
    }
    curve(path, 3.7, 0.02, sand);
    for (let i = 0; i < Math.min(106, (w * d) / 136); i++) {
      const u = (rng() - 0.5) * across * 0.93,
        v = (rng() - 0.5) * deep * 0.92;
      if (Math.abs(v - Math.sin((u / across + 0.5) * 8.4 + seed) * deep * 0.18) < 6) continue;
      if (allotment && Math.abs(u) < across * 0.28 && v > deep * 0.18) continue;
      plant(u, v, 0.86 + rng() * 1.24, i + seed);
    }
    if (!allotment) return;
    // Raised beds border a single stretch of the park path.
    const width = across * 0.52;
    bed(0, deep * 0.324, 0.045, width, deep * 0.25, 0, sand);
    const rows = Math.floor(width / 7.5);
    for (let i = 0; i < rows; i++) {
      const u = (i - (rows - 1) * 0.5) * 7.5;
      for (let j = 0; j < 3; j++) {
        const v = deep * (0.25 + j * 0.073);
        bed(u, v, 0.05, 5.9, deep * 0.056, 0.56, 0x926143);
        bed(
          u,
          v,
          0.61,
          5.5,
          deep * 0.051,
          0.44,
          [0x84a053, 0x537950, 0xdea961, 0x669061][(j + i * 3) % 4]!,
        );
      }
    }
  }

  // Brick research campus with a split courtyard and a copper-roofed rotunda.
  function campus(x: number, z: number, w: number, d: number, seed: number) {
    const pavedW = w * 0.84,
      pavedD = d * 0.8;
    box(x, -0.03, z, pavedW, 0.21, pavedD, 0xc2bca9, 4.2);
    const northZ = z - pavedD * 0.26;
    for (const side of [-1, 1]) {
      const bx = x + pavedW * 0.24 * side;
      build(bx, northZ, pavedW * 0.39, pavedD * 0.31, 10.4, side < 0 ? 2 : 1, seed + side);
      for (let i = 0; i < 5; i++)
        tree(x + side * pavedW * 0.43, z + pavedD * (i * 0.077 + 0.03), 1.1, seed + i);
    }
    const hz = z + pavedD * 0.175,
      r = Math.min(pavedW, pavedD) * 0.215;
    contact.shade(x, 0.192, hz, r * 1.8, r * 1.8, 6);
    site.round(x, 0.18, hz, r * 1.23, r * 1.23, 0.65, limestone, 32);
    site.round(x, 0.83, hz, r * 0.95, r * 0.95, 7.2, steel, 24);
    for (let i = 0; i < 24; i++) {
      const a = (i * Math.PI) / 12;
      site.round(x + r * Math.cos(a), 0.83, hz + r * Math.sin(a), 0.72, 0.72, 7.4, limestone, 6);
    }
    site.round(x, 8.03, hz, r * 1.13, r * 1.13, 1.22, limestone, 32);
    for (let i = 0; i < 5; i++) {
      const band = (k: number) => r * 1.08 * Math.sqrt(1 - (k / 5.1) ** 2);
      site.prism(
        Array.from({ length: 32 }, (_, j) => {
          const a = (j * Math.PI) / 16;
          return [x + Math.cos(a) * band(i), hz + Math.sin(a) * band(i)];
        }),
        9.25 + i * 1.8,
        1.8,
        i % 2 ? 0x598782 : 0x628f86,
        1 - band(i + 1) / band(i),
      );
    }
    site.round(x, 18.25, hz, r * 0.22, r * 0.22, 1.4, steel);
    site.round(x, 19.65, hz, r * 0.25, r * 0.25, 0.3, 0xcdab77);
    for (let i = 0; i < 24; i++)
      tree(x + w * (rng() - 0.5) * 0.9, z - d * (0.41 + rng() * 0.065), 0.82 + 0.65 * rng(), i, -0.038);
  }

  // Tennis courts, low perimeter hedge, and stepped spectators' benches.
  function courts(x: number, z: number, w: number, d: number, seed: number) {
    const n = Math.min(3, Math.floor((w - 10) / 17));
    box(x, -0.03, z, n * 17 + 5, 0.14, 39, 0xb4ad98, 2);
    for (let i = 0; i < n; i++) {
      const tx = x + (i - (n - 1) / 2) * 17;
      box(tx, 0.11, z, 16.5, 0.04, 34, 0x538576);
      box(tx, 0.15, z, 11, 0.03, 23.8, i % 2 ? 0x548794 : 0x437991);
      for (const s of [-1, 1]) {
        for (const off of [4.15, 5.5]) box(tx + s * off, 0.19, z, 0.18, 0, 23.8, limestone);
        box(tx, 0.19, z + s * 11.9, 11, 0, 0.2, limestone);
        box(tx, 0.19, z + s * 6.4, 8.3, 0, 0.16, limestone);
      }
      box(tx, 0.19, z, 0.16, 0, 12.8, limestone);
      box(tx, 0.19, z, 12, 0.92, 0.12, steel);
      box(tx, 1.11, z, 12, 0.08, 0.13, limestone);
    }
    for (const s of [-1, 1]) {
      box(x, 0.12, z + s * 18, n * 17, 0.87, 1.1, 0x4c7548);
      for (let i = 0; i < 4; i++)
        box(x + s * (n * 8.5 + 3.5 + i), 0, z, 1, 0.64 + i * 0.6, 18, i % 2 ? limestone : steel);
    }
    for (let i = 0; i < 50; i++) {
      const u = (rng() - 0.5) * w * 0.91,
        v = (rng() - 0.5) * d * 0.91;
      if (Math.abs(u) < n * 8.5 + 12 && Math.abs(v) < 26) continue;
      tree(x + u, z + v, 0.9 + rng(), seed + i, -0.038);
    }
  }

  function apartments(x: number, z: number, w: number, d: number, seed: number) {
    const wide = w > d;
    const span = wide ? w : d;
    const count = Math.max(1, Math.floor(span / 39));
    const step = (span - 6) / count;
    const depth = Math.min(37, (wide ? d : w) * 0.64);
    const strip = step * count;
    box(x, -0.03, z, wide ? strip : depth + 8, 0.21, wide ? depth + 8 : strip, 0xc3c2ba, 3);
    for (let i = 0; i < count; i++) {
      const u = (i - (count - 1) / 2) * step;
      const tx = x + (wide ? u : 0),
        tz = z + (wide ? 0 : u);
      build(
        tx,
        tz,
        wide ? step - 8 : depth,
        wide ? depth : step - 8,
        10.5 + rng() * 6,
        (seed + i) % 6,
        seed + i * 37,
      );
      for (const s of [-1, 1])
        for (let k = 0; k < 5; k++) {
          const v = s * (depth / 2 + 7 + rng() * 6),
            a = u + step * (k / 5 - 0.4);
          tree(x + (wide ? a : v), z + (wide ? v : a), 0.78 + rng() * 0.71, i + k + seed, -0.038);
        }
    }
  }

  const sx = xs[0]!,
    ex = xs.at(-1)!,
    sz = -ys.at(-1)!,
    ez = -ys[0]!;
  const widths: Point[] = [
    [minX + 4, sx - 74],
    [ex + 74, maxX - 4],
  ];
  const depths: Point[] = [
    [minZ + 4, sz - 74],
    [ez + 74, maxZ - 4],
  ];
  for (let i = 1; i < xs.length; i++) widths.push([xs[i - 1]! + 18, xs[i]! - 18]);
  for (let i = 1; i < ys.length; i++) depths.push([-ys[i]! + 18, -ys[i - 1]! - 18]);
  for (const [j, [z0, z1]] of depths.entries())
    for (const [i, [x0, x1]] of widths.entries()) {
      if (i > 1 && j > 1) continue;
      const x = (x0 + x1) / 2,
        z = (z0 + z1) / 2,
        w = x1 - x0,
        d = z1 - z0;
      if (w < 28 || d < 28) continue;
      const seed = 175 + i * 27 + j * 37;
      if (i === 0 && j === 0) pond(x, z, w, d, seed);
      else if (i === 0 && j === 1 && w > 95 && d > 83) stadium(x, z, w, d);
      else if (i === 1 && j === 0 && w > 82 && d > 78) campus(x, z, w, d, seed);
      else if (i === 1 && j === 1 && w > 56 && d > 49) courts(x, z, w, d, seed);
      else if ((i + j) % 3 === 0 && Math.min(w, d) > 54) apartments(x, z, w, d, seed);
      else gardens(x, z, w, d, seed, i === 0 && j === 2);
    }
}
