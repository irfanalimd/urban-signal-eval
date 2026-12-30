import * as THREE from "three";

/** Deterministic Mulberry32 PRNG (zero Math.random() so SwiftShader PNGs remain bit-identical). */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return [c, c.getContext("2d")!];
}

function finishTex(
  canvas: HTMLCanvasElement,
  anisotropy: number,
  srgb: boolean,
  repeat = true,
  rx = 1,
  ry = 1,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = Math.min(8, Math.max(1, anisotropy));
  if (repeat) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(rx, ry);
  } else {
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
  }
  tex.needsUpdate = true;
  return tex;
}

/** Synthesize deterministic equirectangular studio sky-dome IBL through PMREMGenerator. */
export function createStudioEnv(renderer: THREE.WebGLRenderer, dusk: boolean): THREE.Texture | null {
  let eqTex: THREE.CanvasTexture | undefined;
  let pmrem: THREE.PMREMGenerator | undefined;
  try {
    const [c, ctx] = makeCanvas(512, 256);
    const grad = ctx.createLinearGradient(0, 0, 0, 256);
    if (!dusk) {
      // Golden Hour architectural studio sky: cerulean zenith -> peach-gold horizon -> warm stone ground bounce
      grad.addColorStop(0.0, "#4f83c4");
      grad.addColorStop(0.28, "#93bde3");
      grad.addColorStop(0.45, "#f2ddc1");
      grad.addColorStop(0.51, "#ffe9c7");
      grad.addColorStop(0.56, "#cfd4dc");
      grad.addColorStop(1.0, "#7b828d");
    } else {
      // Blue Hour twilight sky: deep indigo zenith -> cool periwinkle -> subtle warm amber-magenta horizon -> slate bounce
      grad.addColorStop(0.0, "#12213b");
      grad.addColorStop(0.28, "#264069");
      grad.addColorStop(0.45, "#596a8d");
      grad.addColorStop(0.51, "#d99262");
      grad.addColorStop(0.57, "#2a354b");
      grad.addColorStop(1.0, "#161d2b");
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 256);

    // Soft directional sun / moonlight specular lobe so car clearcoats and glass walls catch clean highlights
    const sx = dusk ? 350 : 140;
    const sy = dusk ? 88 : 96;
    const lobe = ctx.createRadialGradient(sx, sy, 4, sx, sy, dusk ? 68 : 84);
    if (!dusk) {
      lobe.addColorStop(0.0, "rgba(255,248,225,0.95)");
      lobe.addColorStop(0.35, "rgba(255,226,175,0.45)");
      lobe.addColorStop(1.0, "rgba(255,226,175,0)");
    } else {
      lobe.addColorStop(0.0, "rgba(210,230,255,0.85)");
      lobe.addColorStop(0.4, "rgba(145,185,245,0.28)");
      lobe.addColorStop(1.0, "rgba(145,185,245,0)");
    }
    ctx.fillStyle = lobe;
    ctx.fillRect(0, 0, 512, 256);

    // Warm horizon city bounce opposite moon in Dusk
    if (dusk) {
      const glow = ctx.createRadialGradient(130, 128, 6, 130, 128, 95);
      glow.addColorStop(0.0, "rgba(251,191,36,0.42)");
      glow.addColorStop(0.5, "rgba(217,119,6,0.16)");
      glow.addColorStop(1.0, "rgba(217,119,6,0)");
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, 512, 256);
    }

    eqTex = new THREE.CanvasTexture(c);
    eqTex.colorSpace = THREE.SRGBColorSpace;
    eqTex.mapping = THREE.EquirectangularReflectionMapping;

    pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileEquirectangularShader();
    const rt = pmrem.fromEquirectangular(eqTex);
    return rt.texture;
  } catch {
    return null;
  } finally {
    eqTex?.dispose();
    pmrem?.dispose();
  }
}

export interface PbrMapSet {
  map: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  emissiveMap?: THREE.CanvasTexture;
}

/** 512x512 weathered urban asphalt: fine aggregate, subtle wheel tracks, and sealed tar seams. */
export function makeAsphaltTextures(anisotropy: number): PbrMapSet {
  const S = 512;
  const rng = makeRng(4011);
  const [cCol, ctxC] = makeCanvas(S, S);
  const [cRough, ctxR] = makeCanvas(S, S);
  const [cBump, ctxB] = makeCanvas(S, S);

  ctxC.fillStyle = "#48505d";
  ctxC.fillRect(0, 0, S, S);
  ctxR.fillStyle = "#dcdcdc"; // ~0.86 roughness baseline
  ctxR.fillRect(0, 0, S, S);
  ctxB.fillStyle = "#808080";
  ctxB.fillRect(0, 0, S, S);

  // Subtle darker smoother wheel-polish tracks
  for (const x of [96, 172, 256, 336, 412]) {
    const gC = ctxC.createLinearGradient(x - 28, 0, x + 28, 0);
    gC.addColorStop(0, "rgba(25,29,36,0)");
    gC.addColorStop(0.5, "rgba(25,29,36,0.22)");
    gC.addColorStop(1, "rgba(25,29,36,0)");
    ctxC.fillStyle = gC;
    ctxC.fillRect(x - 28, 0, 56, S);

    const gR = ctxR.createLinearGradient(x - 28, 0, x + 28, 0);
    gR.addColorStop(0, "rgba(170,170,170,0)");
    gR.addColorStop(0.5, "rgba(170,170,170,0.45)");
    gR.addColorStop(1, "rgba(170,170,170,0)");
    ctxR.fillStyle = gR;
    ctxR.fillRect(x - 28, 0, 56, S);
  }

  // Fine mineral aggregate speckle
  for (let i = 0; i < 18000; i++) {
    const x = Math.floor(rng() * S);
    const y = Math.floor(rng() * S);
    const w = rng() < 0.7 ? 1 : 2;
    const d = Math.floor((rng() - 0.5) * 44);
    const b = 74 + d;
    ctxC.fillStyle = `rgb(${b - 2},${b + 2},${b + 8})`;
    ctxC.fillRect(x, y, w, w);

    const bv = Math.max(20, Math.min(240, 128 + d * 2));
    ctxB.fillStyle = `rgb(${bv},${bv},${bv})`;
    ctxB.fillRect(x, y, w, w);

    if (i % 3 === 0) {
      const rv = Math.max(150, Math.min(250, 215 - d));
      ctxR.fillStyle = `rgb(${rv},${rv},${rv})`;
      ctxR.fillRect(x, y, 2, 2);
    }
  }

  // Subtle sealed transverse/longitudinal tar cracks
  ctxC.strokeStyle = "rgba(22,25,31,0.52)";
  ctxR.strokeStyle = "rgba(115,115,115,0.65)";
  ctxB.strokeStyle = "rgba(70,70,70,0.65)";
  ctxC.lineWidth = 1.4;
  ctxR.lineWidth = 2.0;
  ctxB.lineWidth = 1.6;
  for (let k = 0; k < 5; k++) {
    let cx = rng() * S;
    let cy = rng() * S;
    for (const ctx of [ctxC, ctxR, ctxB]) {
      ctx.beginPath();
      ctx.moveTo(cx, cy);
    }
    for (let s = 0; s < 10; s++) {
      cx += (rng() - 0.35) * 32;
      cy += (rng() - 0.5) * 28;
      for (const ctx of [ctxC, ctxR, ctxB]) ctx.lineTo(cx, cy);
    }
    for (const ctx of [ctxC, ctxR, ctxB]) ctx.stroke();
  }

  return {
    map: finishTex(cCol, anisotropy, true),
    roughnessMap: finishTex(cRough, anisotropy, false),
    bumpMap: finishTex(cBump, anisotropy, false),
  };
}

/** 256x256 architectural concrete sidewalk paver grid. */
export function makeSidewalkTextures(anisotropy: number): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
} {
  const S = 256;
  const rng = makeRng(4027);
  const [cCol, ctxC] = makeCanvas(S, S);
  const [cBump, ctxB] = makeCanvas(S, S);

  const cells = 4;
  const step = S / cells;
  ctxB.fillStyle = "#c8c8c8";
  ctxB.fillRect(0, 0, S, S);

  for (let gx = 0; gx < cells; gx++) {
    for (let gy = 0; gy < cells; gy++) {
      const base = 194 + Math.floor((rng() - 0.5) * 14);
      ctxC.fillStyle = `rgb(${base + 2},${base + 2},${base})`;
      ctxC.fillRect(gx * step, gy * step, step, step);
    }
  }
  for (let i = 0; i < 4000; i++) {
    const x = Math.floor(rng() * S);
    const y = Math.floor(rng() * S);
    const v = 180 + Math.floor(rng() * 34);
    ctxC.fillStyle = `rgba(${v},${v},${v},0.28)`;
    ctxC.fillRect(x, y, 2, 2);
    const bv = 170 + Math.floor(rng() * 48);
    ctxB.fillStyle = `rgb(${bv},${bv},${bv})`;
    ctxB.fillRect(x, y, 2, 2);
  }
  // Paver expansion joints
  ctxC.strokeStyle = "rgba(105,112,122,0.38)";
  ctxB.strokeStyle = "rgba(65,65,65,0.85)";
  ctxC.lineWidth = 1.8;
  ctxB.lineWidth = 2.4;
  for (let i = 0; i <= cells; i++) {
    const p = i * step;
    for (const ctx of [ctxC, ctxB]) {
      ctx.beginPath();
      ctx.moveTo(p, 0);
      ctx.lineTo(p, S);
      ctx.moveTo(0, p);
      ctx.lineTo(S, p);
      ctx.stroke();
    }
  }
  return {
    map: finishTex(cCol, anisotropy, true, true, 1, 1),
    bumpMap: finishTex(cBump, anisotropy, false, true, 1, 1),
  };
}

/** 256x256 mowed botanical park grass with alternating lawn stripes. */
export function makeParkGrassTexture(anisotropy: number): THREE.CanvasTexture {
  const S = 256;
  const rng = makeRng(4051);
  const [c, ctx] = makeCanvas(S, S);
  const stripe = 32;
  for (let y = 0; y < S; y += stripe) {
    ctx.fillStyle = (y / stripe) % 2 === 0 ? "#6d8f66" : "#678960";
    ctx.fillRect(0, y, S, stripe);
  }
  for (let i = 0; i < 6500; i++) {
    const x = Math.floor(rng() * S);
    const y = Math.floor(rng() * S);
    const tint = rng();
    ctx.fillStyle =
      tint < 0.35
        ? "rgba(82,115,74,0.35)"
        : tint < 0.72
          ? "rgba(128,162,116,0.28)"
          : "rgba(148,170,122,0.22)";
    ctx.fillRect(x, y, 2, 2);
  }
  return finishTex(c, anisotropy, true, true, 1, 1);
}

/** 256x256 architectural membrane/ballast gravel roof texture. */
export function makeRoofTextures(anisotropy: number): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
} {
  const S = 256;
  const rng = makeRng(4079);
  const [cCol, ctxC] = makeCanvas(S, S);
  const [cBump, ctxB] = makeCanvas(S, S);
  ctxC.fillStyle = "#b8b4ab";
  ctxC.fillRect(0, 0, S, S);
  ctxB.fillStyle = "#888888";
  ctxB.fillRect(0, 0, S, S);

  // Membrane seam lines
  ctxC.strokeStyle = "rgba(110,108,104,0.28)";
  ctxC.lineWidth = 1.5;
  for (let x = 0; x < S; x += 64) {
    ctxC.beginPath();
    ctxC.moveTo(x, 0);
    ctxC.lineTo(x, S);
    ctxC.stroke();
  }
  // Fine ballast speckle
  for (let i = 0; i < 8000; i++) {
    const x = Math.floor(rng() * S);
    const y = Math.floor(rng() * S);
    const d = Math.floor((rng() - 0.5) * 32);
    ctxC.fillStyle = `rgb(${182 + d},${179 + d},${171 + d})`;
    ctxC.fillRect(x, y, 2, 2);
    const bv = Math.max(40, Math.min(220, 130 + d * 2));
    ctxB.fillStyle = `rgb(${bv},${bv},${bv})`;
    ctxB.fillRect(x, y, 2, 2);
  }
  return {
    map: finishTex(cCol, anisotropy, true, true, 1, 1),
    bumpMap: finishTex(cBump, anisotropy, false, true, 1, 1),
  };
}

/** 128x128 deep navy photovoltaic solar panel grid with crisp silver busbars. */
export function makeSolarPanelTexture(anisotropy: number): THREE.CanvasTexture {
  const S = 128;
  const [c, ctx] = makeCanvas(S, S);
  ctx.fillStyle = "#172554";
  ctx.fillRect(0, 0, S, S);
  const gr = ctx.createLinearGradient(0, 0, S, S);
  gr.addColorStop(0, "rgba(56,189,248,0.18)");
  gr.addColorStop(0.5, "rgba(30,58,138,0.08)");
  gr.addColorStop(1, "rgba(96,165,250,0.22)");
  ctx.fillStyle = gr;
  ctx.fillRect(0, 0, S, S);

  ctx.strokeStyle = "rgba(203,213,225,0.68)";
  ctx.lineWidth = 1.6;
  for (let i = 0; i <= 4; i++) {
    const x = (i * S) / 4;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, S);
    ctx.stroke();
  }
  ctx.strokeStyle = "rgba(148,163,184,0.45)";
  ctx.lineWidth = 1.0;
  for (let i = 0; i <= 8; i++) {
    const y = (i * S) / 8;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(S, y);
    ctx.stroke();
  }
  return finishTex(c, anisotropy, true, true, 1, 1);
}

export type FacadeStyle = "glass" | "limestone" | "terracotta" | "concrete";

/** 512x512 procedural architectural facade atlas with matching roughness, bump & Dusk emissive maps. */
export function makeFacadeAtlas(style: FacadeStyle, anisotropy: number): PbrMapSet {
  const S = 512;
  const seedMap: Record<FacadeStyle, number> = {
    glass: 5101,
    limestone: 5209,
    terracotta: 5303,
    concrete: 5407,
  };
  const rng = makeRng(seedMap[style]);
  const [cCol, ctxC] = makeCanvas(S, S);
  const [cRough, ctxR] = makeCanvas(S, S);
  const [cBump, ctxB] = makeCanvas(S, S);
  const [cEmis, ctxE] = makeCanvas(S, S);

  // Clear emissive to pitch black so unlit mullions/walls never glow in Dusk
  ctxE.fillStyle = "#000000";
  ctxE.fillRect(0, 0, S, S);

  const pickLitColor = () => {
    const r = rng();
    if (style === "glass") {
      if (r < 0.48) return null;
      if (r < 0.72) return "#ffd28a"; // warm tungsten
      if (r < 0.88) return "#fff0c7"; // soft office cream
      return "#a5d8ff"; // cool late-shift screen glow
    }
    if (r < 0.5) return null;
    if (r < 0.82) return "#ffc970";
    if (r < 0.94) return "#ffe7b0";
    return "#bcd8ff";
  };

  if (style === "glass") {
    // Sleek steel-mullioned curtain wall with subtle sky reflection variation
    ctxC.fillStyle = "#4b627a";
    ctxC.fillRect(0, 0, S, S);
    ctxR.fillStyle = "#727272";
    ctxR.fillRect(0, 0, S, S);
    ctxB.fillStyle = "#a0a0a0";
    ctxB.fillRect(0, 0, S, S);

    const cols = 8;
    const rows = 4;
    const cw = S / cols;
    const rh = S / rows;
    for (let r = 0; r < rows; r++) {
      // Spandrel floor slab band
      ctxC.fillStyle = "#2d3b4d";
      ctxC.fillRect(0, r * rh, S, rh * 0.24);
      ctxR.fillStyle = "#888888";
      ctxR.fillRect(0, r * rh, S, rh * 0.24);
      ctxB.fillStyle = "#d0d0d0";
      ctxB.fillRect(0, r * rh, S, rh * 0.24);

      for (let c = 0; c < cols; c++) {
        const px = c * cw + 3;
        const py = r * rh + rh * 0.24 + 2;
        const pw = cw - 6;
        const ph = rh * 0.76 - 5;

        const shade = 72 + Math.floor(rng() * 34);
        const sky = ctxC.createLinearGradient(px, py, px, py + ph);
        sky.addColorStop(0, `rgb(${shade + 22},${shade + 50},${shade + 78})`);
        sky.addColorStop(0.55, `rgb(${shade},${shade + 26},${shade + 52})`);
        sky.addColorStop(1, `rgb(${shade - 12},${shade + 10},${shade + 28})`);
        ctxC.fillStyle = sky;
        ctxC.fillRect(px, py, pw, ph);

        // Subtle interior venetian blind hint on some panes
        if (rng() < 0.35) {
          ctxC.fillStyle = "rgba(215,228,240,0.22)";
          ctxC.fillRect(px, py, pw, ph * (0.25 + rng() * 0.35));
        }

        // Smooth reflective glass vs matte aluminum mullions
        ctxR.fillStyle = "#202020";
        ctxR.fillRect(px, py, pw, ph);
        ctxB.fillStyle = "#626262";
        ctxB.fillRect(px, py, pw, ph);

        const lit = pickLitColor();
        if (lit) {
          const eg = ctxE.createLinearGradient(px, py, px, py + ph);
          eg.addColorStop(0, lit);
          eg.addColorStop(1, "rgba(255,196,110,0.45)");
          ctxE.fillStyle = eg;
          ctxE.fillRect(px + 2, py + 2, pw - 4, ph - 4);
        }
      }
    }
  } else if (style === "limestone") {
    ctxC.fillStyle = "#ddd5c4";
    ctxC.fillRect(0, 0, S, S);
    ctxR.fillStyle = "#dbdbdb";
    ctxR.fillRect(0, 0, S, S);
    ctxB.fillStyle = "#b8b8b8";
    ctxB.fillRect(0, 0, S, S);

    // Subtle limestone ashlar courses
    ctxC.strokeStyle = "rgba(145,134,116,0.24)";
    ctxB.strokeStyle = "rgba(85,85,85,0.42)";
    ctxC.lineWidth = 1.5;
    for (let y = 0; y < S; y += 32) {
      ctxC.beginPath();
      ctxC.moveTo(0, y);
      ctxC.lineTo(S, y);
      ctxC.stroke();
      ctxB.beginPath();
      ctxB.moveTo(0, y);
      ctxB.lineTo(S, y);
      ctxB.stroke();
    }
    for (let i = 0; i < 4500; i++) {
      const x = Math.floor(rng() * S);
      const y = Math.floor(rng() * S);
      const d = Math.floor((rng() - 0.5) * 18);
      ctxC.fillStyle = `rgba(${210 + d},${202 + d},${186 + d},0.35)`;
      ctxC.fillRect(x, y, 3, 2);
    }

    const cols = 6;
    const rows = 4;
    const cw = S / cols;
    const rh = S / rows;
    for (let r = 0; r < rows; r++) {
      // Horizontal cornice ledge per floor
      ctxC.fillStyle = "#e8e1d2";
      ctxC.fillRect(0, r * rh, S, 10);
      ctxC.fillStyle = "rgba(95,88,78,0.22)";
      ctxC.fillRect(0, r * rh + 10, S, 4);
      ctxB.fillStyle = "#e6e6e6";
      ctxB.fillRect(0, r * rh, S, 10);

      for (let c = 0; c < cols; c++) {
        const px = c * cw + 14;
        const py = r * rh + 24;
        const pw = cw - 28;
        const ph = rh - 44;

        // Recessed stone frame + sill
        ctxC.fillStyle = "#8a8378";
        ctxC.fillRect(px - 3, py - 3, pw + 6, ph + 6);
        ctxC.fillStyle = "#ece7db";
        ctxC.fillRect(px - 5, py + ph + 2, pw + 10, 6);
        ctxB.fillStyle = "#f2f2f2";
        ctxB.fillRect(px - 5, py + ph + 2, pw + 10, 6);

        // Dark architectural glazing
        const wg = ctxC.createLinearGradient(px, py, px, py + ph);
        wg.addColorStop(0, "#3b4c61");
        wg.addColorStop(1, "#222c38");
        ctxC.fillStyle = wg;
        ctxC.fillRect(px, py, pw, ph);
        // Center mullion
        ctxC.fillStyle = "#5c5a55";
        ctxC.fillRect(px + pw * 0.5 - 1.5, py, 3, ph);

        ctxR.fillStyle = "#262626";
        ctxR.fillRect(px, py, pw, ph);
        ctxB.fillStyle = "#3e3e3e";
        ctxB.fillRect(px, py, pw, ph);

        const lit = pickLitColor();
        if (lit) {
          ctxE.fillStyle = lit;
          ctxE.fillRect(px + 2, py + 2, pw * 0.5 - 3, ph - 4);
          if (rng() < 0.72) ctxE.fillRect(px + pw * 0.5 + 1.5, py + 2, pw * 0.5 - 3, ph - 4);
        }
      }
    }
  } else if (style === "terracotta") {
    ctxC.fillStyle = "#b37c66";
    ctxC.fillRect(0, 0, S, S);
    ctxR.fillStyle = "#e0e0e0";
    ctxR.fillRect(0, 0, S, S);
    ctxB.fillStyle = "#b0b0b0";
    ctxB.fillRect(0, 0, S, S);

    // Warm brick masonry texture
    for (let y = 0; y < S; y += 10) {
      const off = ((y / 10) % 2) * 14;
      for (let x = -14; x < S; x += 28) {
        const d = Math.floor((rng() - 0.5) * 26);
        ctxC.fillStyle = `rgb(${176 + d},${120 + Math.floor(d * 0.7)},${98 + Math.floor(d * 0.55)})`;
        ctxC.fillRect(x + off + 1, y + 1, 26, 8);
      }
    }

    const cols = 6;
    const rows = 4;
    const cw = S / cols;
    const rh = S / rows;
    for (let r = 0; r < rows; r++) {
      // Limestone belt course
      ctxC.fillStyle = "#d9d1c5";
      ctxC.fillRect(0, r * rh, S, 8);
      ctxB.fillStyle = "#e2e2e2";
      ctxB.fillRect(0, r * rh, S, 8);

      for (let c = 0; c < cols; c++) {
        const px = c * cw + 15;
        const py = r * rh + 24;
        const pw = cw - 30;
        const ph = rh - 44;

        ctxC.fillStyle = "#dfd7ca";
        ctxC.fillRect(px - 3, py - 5, pw + 6, 6); // stone lintel
        ctxC.fillRect(px - 4, py + ph + 1, pw + 8, 5); // stone sill

        const wg = ctxC.createLinearGradient(px, py, px, py + ph);
        wg.addColorStop(0, "#334155");
        wg.addColorStop(1, "#1e293b");
        ctxC.fillStyle = wg;
        ctxC.fillRect(px, py, pw, ph);
        ctxC.fillStyle = "#d9d1c5";
        ctxC.fillRect(px, py + ph * 0.48, pw, 2.5);
        ctxC.fillRect(px + pw * 0.5 - 1.2, py, 2.4, ph);

        ctxR.fillStyle = "#242424";
        ctxR.fillRect(px, py, pw, ph);
        ctxB.fillStyle = "#3a3a3a";
        ctxB.fillRect(px, py, pw, ph);

        const lit = pickLitColor();
        if (lit) {
          ctxE.fillStyle = lit;
          ctxE.fillRect(px + 2, py + 2, pw - 4, ph - 4);
        }
      }
    }
  } else {
    // Architectural pale concrete with crisp vertical sun-shading fins & continuous ribbon windows
    ctxC.fillStyle = "#cfd3d8";
    ctxC.fillRect(0, 0, S, S);
    ctxR.fillStyle = "#d4d4d4";
    ctxR.fillRect(0, 0, S, S);
    ctxB.fillStyle = "#b8b8b8";
    ctxB.fillRect(0, 0, S, S);

    const rows = 4;
    const rh = S / rows;
    for (let r = 0; r < rows; r++) {
      const py = r * rh + rh * 0.3;
      const ph = rh * 0.52;
      // Ribbon window band
      const wg = ctxC.createLinearGradient(0, py, 0, py + ph);
      wg.addColorStop(0, "#41546b");
      wg.addColorStop(1, "#253140");
      ctxC.fillStyle = wg;
      ctxC.fillRect(0, py, S, ph);
      ctxR.fillStyle = "#222222";
      ctxR.fillRect(0, py, S, ph);
      ctxB.fillStyle = "#484848";
      ctxB.fillRect(0, py, S, ph);

      for (let x = 0; x < S; x += 64) {
        const lit = pickLitColor();
        if (lit) {
          ctxE.fillStyle = lit;
          ctxE.fillRect(x + 8, py + 3, 48, ph - 6);
        }
      }

      // Vertical architectural fins casting crisp shadows
      for (let x = 0; x < S; x += 32) {
        ctxC.fillStyle = "#dde1e6";
        ctxC.fillRect(x, r * rh, 6, rh);
        ctxC.fillStyle = "rgba(35,42,54,0.22)";
        ctxC.fillRect(x + 6, py, 4, ph);
        ctxB.fillStyle = "#ececec";
        ctxB.fillRect(x, r * rh, 6, rh);
        ctxR.fillStyle = "#d0d0d0";
        ctxR.fillRect(x, r * rh, 6, rh);
      }
      // Slab overhang shadow reveal
      ctxC.fillStyle = "rgba(30,36,46,0.26)";
      ctxC.fillRect(0, py, S, 5);
    }
  }

  return {
    map: finishTex(cCol, anisotropy, true, true, 1, 1),
    roughnessMap: finishTex(cRough, anisotropy, false, true, 1, 1),
    bumpMap: finishTex(cBump, anisotropy, false, true, 1, 1),
    emissiveMap: finishTex(cEmis, anisotropy, true, true, 1, 1),
  };
}

/** 128x128 soft twin-cone forward headlight beam alpha/color map (vehicle forward = top -V). */
export function makeHeadlightBeamTexture(): THREE.CanvasTexture {
  const S = 128;
  const [c, ctx] = makeCanvas(S, S);
  ctx.clearRect(0, 0, S, S);
  // Cross-sections widen smoothly with distance from both lamps.
  for (const cx of [44, 84]) {
    for (let y = 0; y < 124; y++) {
      const t = (124 - y) / 124;
      const w = 9 + 39 * t;
      const g = ctx.createLinearGradient(cx - w, 0, cx + w, 0);
      const opacity = 0.79 * (1 - t) ** 1.6;
      g.addColorStop(0, "rgba(255,215,130,0)");
      g.addColorStop(0.5, "rgba(255,231,166," + opacity + ")");
      g.addColorStop(1, "rgba(255,215,130,0)");
      ctx.fillStyle = g;
      ctx.fillRect(0, y, S, 1);
    }
  }
  return finishTex(c, 4, true, false);
}

/** 128x128 warm amber radial streetlamp light-pool decal for Dusk sidewalks/asphalt. */
export function makeLampPoolTexture(): THREE.CanvasTexture {
  const S = 128;
  const [c, ctx] = makeCanvas(S, S);
  const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 62);
  g.addColorStop(0.0, "rgba(255,178,81,0.66)");
  g.addColorStop(0.32, "rgba(255,165,67,0.3)");
  g.addColorStop(0.72, "rgba(250,149,39,0.09)");
  g.addColorStop(1.0, "rgba(245,158,11,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  return finishTex(c, 4, true, false);
}

/** 128x128 soft radial glow texture for ambulance emergency spill in Dusk. */
export function makeSoftGlowTexture(hex: string): THREE.CanvasTexture {
  const S = 128;
  const [c, ctx] = makeCanvas(S, S);
  const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 62);
  g.addColorStop(0.0, hex);
  g.addColorStop(0.42, hex.replace("1)", "0.35)"));
  g.addColorStop(1.0, hex.replace("1)", "0)"));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  return finishTex(c, 4, true, false);
}

/** Studio cyclorama and broad contact shadow beneath the presentation base. */
export function makeStudioFloor(w: number, d: number) {
  const [canvas, ctx] = makeCanvas(1024, 1024);
  const gradient = ctx.createRadialGradient(512, 512, 35, 512, 512, 475);
  gradient.addColorStop(0, "#fffdf7");
  gradient.addColorStop(0.46, "#e3e4df");
  gradient.addColorStop(0.73, "#c1c9cd");
  gradient.addColorStop(1, "#98a6b1");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 1024, 1024);
  // Draw inside the footprint so the source rectangle stays hidden under the base.
  const scale = 1024 / Math.max(w, d) / 2.6;
  const width = (w + 24) * scale,
    depth = (d + 24) * scale;
  for (const [radius, offset, alpha] of [
    [32, 10, 0.4],
    [14, 7, 0.46],
    [5, 2, 0.65],
  ] as const) {
    ctx.shadowColor = "rgba(17,27,35," + alpha + ")";
    ctx.shadowBlur = radius;
    ctx.shadowOffsetX = offset;
    ctx.shadowOffsetY = -offset * 0.68;
    ctx.fillStyle = "#24323a";
    ctx.fillRect(512 - width / 2, 512 - depth / 2, width, depth);
  }
  return finishTex(canvas, 1, true, false);
}
