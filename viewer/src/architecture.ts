import type { Grounding, Masonry } from "./miniatures.js";

export function architecturalDetails(stone: Masonry, contact: Grounding) {
  const block = stone.box.bind(stone);
  const chalk = 0xe0d9c7,
    slate = 0x394f5d,
    zinc = 0x91a0a3,
    brass = 0xba8455;
  const gardens = [0x647f4b, 0x809951, 0x526e49];

  /** Cornices and storefronts articulate each street frontage at pedestrian scale. */
  function arcade(x: number, z: number, w: number, d: number, y: number, seed: number) {
    const trim = [slate, chalk, brass, 0x867b6a][seed % 4]!;
    for (const isEast of [false, true]) {
      const along = isEast ? d : w;
      const half = (isEast ? w : d) * 0.5;
      const piece = (
        u: number,
        v: number,
        base: number,
        length: number,
        h: number,
        depth: number,
        tint: number,
      ) =>
        block(
          x + (isEast ? v : u),
          base,
          z + (isEast ? u : v),
          isEast ? depth : length,
          h,
          isEast ? length : depth,
          tint,
        );
      piece(0, half, y - 0.18, along + 0.5, 0.22, 0.52, trim);
      if (along < 9) continue;
      const awning = [0x287674, 0xb65939, 0x415771, 0xc5914d, 0x506650][(seed + Number(isEast)) % 5]!;
      const door = along * 0.12 * ((seed % 3) - 1);
      const span = Math.min(13, along * 0.68);
      const h = Math.min(2.94, y - 0.28);
      piece(door, half + 0.08, 0.26, span, h - 0.27, 0.32, 0x2c424e);
      piece(door, half + 0.78, h, span + 0.8, 0.23, 1.8, awning);
      piece(door, half + 1.6, h - 0.15, span + 0.8, 0.24, 0.21, awning);
      piece(door, half + 0.62, 0.185, span + 0.25, 0.12, 1.4, 0xc8c0aa);
      for (const side of [-1, 1]) {
        piece(door + side * 1.04, half + 0.32, 0.3, 0.16, h - 0.3, 0.15, chalk);
        piece(door + side * span * 0.47, half + 1.47, 0.18, 0.22, h - 0.18, 0.22, trim);
      }
    }
  }

  /** Three roof uses plus a screened plant room. Keep maintenance routes between arrays. */
  function roof(
    x: number,
    z: number,
    y: number,
    w: number,
    d: number,
    seed: number,
    mode: "solar" | "crown" | "mixed" = "mixed",
  ) {
    const rim = seed % 3 ? 0xb9b6ab : slate;
    for (const s of [-1, 1]) {
      block(x, y, z + s * (d / 2 - 0.16), w, 0.54, 0.38, rim);
      block(x + s * (w / 2 - 0.16), y, z, 0.38, 0.54, d - 0.32, rim);
    }
    if (mode === "crown" || w < 9 || d < 9) return;
    const side = mode === "solar" || (seed >> 4) % 2 ? 1 : -1;
    const dir = (seed >> 5) % 2 ? 1 : -1;
    const macX = x + w * 0.258 * side,
      macZ = z - d * 0.24 * dir;
    const mw = Math.min(w * 0.32, 6.1),
      md = Math.min(d * 0.34, 7.2),
      mh = 0.95 + (seed % 4) * 0.28;
    contact.shade(macX, y + 0.018, macZ, mw, md, 1.7);
    block(macX, y, macZ, mw, mh, md, 0x9c9e98);
    block(macX, y + mh, macZ, mw + 0.2, 0.15, md + 0.2, chalk);
    for (const s of [-1, 1]) {
      const r = Math.min(mw * 0.3, md * 0.195);
      stone.round(macX, y + mh + 0.15, macZ + s * md * 0.23, r, r, 0.18, slate, 10);
      stone.round(macX, y + mh + 0.33, macZ + s * md * 0.23, r * 0.59, r * 0.59, 0.09, zinc, 8);
    }
    if (d > 16) {
      block(macX, y + 0.14, z + d * 0.11 * dir, 0.85, 0.49, d * 0.41, zinc);
      block(macX - 1.14 * side, y + 0.14, z + d * 0.3 * dir, 2.9, 0.49, 0.85, zinc);
    }
    if (mode === "solar" || w < 12 || d < 12) return;
    const tx = x - 0.172 * w * side,
      tz = z + 0.085 * d * dir;
    const tw = w * 0.495,
      td = d * 0.62;
    if (seed % 5 === 0 || seed % 5 === 1) {
      // Skylight lantern with bronze cap, ribs and a dark shadow reveal.
      contact.shade(tx, y + 0.024, tz, tw, td * 0.7, 1.9);
      block(tx, y, tz, tw, 0.52, td * 0.7, slate);
      block(tx, y + 0.52, tz, tw - 0.33, 1.04, td * 0.7 - 0.33, 0x447384);
      block(tx, y + 1.56, tz, 0.32, 0.17, td * 0.7, brass);
      const bays = Math.max(2, Math.round(td * 0.275));
      for (let i = 0; i <= bays; i++)
        block(tx, y + 1.56, tz + td * 0.7 * (i / bays - 0.5), tw, 0.14, 0.21, zinc);
    } else if (seed % 5 !== 4) {
      // Inhabited roof terrace, planted edges, timber deck and slatted pergola.
      block(tx, y, tz, tw, 0.2, td, 0xaa825d);
      for (const s of [-1, 1]) {
        block(tx + s * tw * 0.45, y + 0.2, tz, 1.08, 0.47, td, 0x695c4c);
        block(tx + s * tw * 0.45, y + 0.67, tz, 1.12, 0.64, td, gardens[(seed + s + 3) % 3]!);
        if (tw >= 7) block(tx + s * tw * 0.295, y + 0.2, tz - td * 0.22, 0.26, 2.22, td * 0.38, brass);
      }
      if (tw >= 7)
        for (let i = 0; i <= 5; i++)
          block(tx, y + 2.42, tz - td * 0.22 + (i - 2.5) * td * 0.072, tw * 0.69, 0.26, 0.48, 0xddb37b);
    } else {
      // Planted roof with maintenance border and gravel paths.
      block(tx, y, tz, tw, 0.28, td, 0x819252);
      for (const s of [-1, 1]) block(tx, y + 0.28, tz + td * s * 0.2, tw, 0.52, td * 0.14, 0x536e46);
    }
  }
  /** Hipped roof with a contrasting ridge cap. The ridge always follows the long face. */
  function hip(x: number, z: number, y: number, w: number, d: number, seed: number, rise: number) {
    const long = w >= d;
    const a = Math.max(w, d) / 2 + 0.48,
      b = Math.min(w, d) / 2 + 0.48;
    const p = (u: number, v: number, h = 0) => [x + (long ? u : -v), y + h, z + (long ? v : u)] as const;
    const l = a - b * 0.68;
    const color = [0x936148, 0x526575, 0x467373, 0x675b54][(seed >> 4) % 4]!;
    block(x, y - 0.3, z, w + 0.97, 0.3, d + 0.97, chalk);
    for (const s of [-1, 1]) {
      stone.facet([p(s * a, s * b), p(s * l, 0, rise), p(-s * l, 0, rise), p(-s * a, s * b)], color);
      stone.facet([p(s * a, -s * b), p(s * l, 0, rise), p(s * a, s * b)], color);
    }
    block(x, y + rise - 0.18, z, long ? 2 * l : 0.43, 0.36, long ? 0.43 : 2 * l, slate);
    const chimney = p(l * 0.72, b * 0.38);
    block(chimney[0], y, chimney[2], 1.25, rise + 0.9, 1.08, 0x965c46);
    block(chimney[0], y + rise + 0.9, chimney[2], 1.46, 0.19, 1.24, chalk);
    // Narrow skylights on the sun-facing pitch.
    for (let u = -l * 0.79; u < l * 0.37; u += 3.3) {
      const a = p(u, b * 0.65, rise * 0.35 + 0.06),
        c = p(u, b * 0.27, rise * 0.73 + 0.06);
      stone.facet(
        [p(u + 1.6, b * 0.65, rise * 0.35 + 0.06), p(u + 1.6, b * 0.27, rise * 0.73 + 0.06), c, a],
        0x294455,
      );
    }
  }
  return { arcade, roof, hip };
}
