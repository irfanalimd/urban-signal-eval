# Visual, 3D Diorama & TMC Console Specification

**Urban Signal Control · Visual Specification · Version 1.1**

> **Scope:** Art direction, Three.js WebGL2 rendering tokens, 1 Hz polyline-clamped binary replay format, twin-future split-screen Replay Lab, and TMC console layout.

---

## 1. Art direction: Architectural Arcade Diorama (not cartoony, not sloppy)

**Visual reference intersection:** *Mini Motorways* (instant traffic legibility, disciplined color hierarchy) × *Art of Rally* (tactile warm directional lighting, clean stylized miniature proportions) × *Cities: Skylines* isometric camera (grounded architectural streetscapes, real lane geometry and markings).

**Core visual rules:**
1. **Zero programmer-art primitives.** No raw unshaded cubes, no glowing wireframe grids, no neon-rainbow color clashes, no floating sprites detached from the road surface.
2. **Strict visual hierarchy (muted world, vivid signal semantics).** Ground, asphalt, sidewalks, and architectural buildings sit in a cohesive, low-saturation matte palette so the human eye immediately reads **moving traffic flow, 4-phase signals, buses, ambulances, and congestion shockwaves**.
3. **2.5D architectural clarity with zero queue occlusion or alpha-sort glitches.** Replace translucent cutaway buildings (which cause WebGL alpha-sorting artifacts) with **solid stylized low-poly architectural blocks** whose heights step down cleanly near intersections (`4–8 m` at intersection corners, `10–18 m` only on outer/mid-block pads), preserving 100% unobstructed sightlines to queues, left-turn bays, and signal bars.
4. **Explicit Y-elevation layer stack (zero z-fighting):** asphalt `y = 0.00 m`, 30 s rolling-speed heat tint `y = 0.01 m`, lane markings / stencils / crosswalks `y = 0.02 m`, instanced vehicle contact-AO quads `y = 0.03 m`, vehicle chassis base `y = 0.04 m`, raised chamfered sidewalks `y = 0.18 m`.
5. **Colorblind-safe redundant encoding:** Never rely on red/green hue alone. Pair signal colors with distinct lane-arrow shapes + radial countdown arcs, and pair congestion road tints with amber/red striped chevrons + numeric `m/s` pills.
6. **Data-only security boundary.** The viewer NEVER executes candidate JavaScript, HTML, or custom shaders. It consumes strictly typed binary/JSON replay frames (Replay Mode) or local WebSocket state packets (TMC Computer-Use Mode) emitted exclusively by the trusted examiner.

---

## 2. Camera geometry & locked presets

Use a `THREE.OrthographicCamera` (eliminating perspective distortion so block lengths and queue ratios remain visually honest across the entire district) with two locked presets:

| Preset | Elevation / Azimuth | Primary use |
|---|---|---|
| **Tactical Top-Down (Default for Comparison & Computer-Use)** | `64°` elevation, `0°` cardinal-aligned | Zero building occlusion, crisp north-up/grid-aligned lane & turn-bay legibility, unambiguous click targets for TMC Computer-Use and twin-future split-screen diffing. |
| **Arcade Diorama Isometric (Showcase / Inspection)** | `42°` elevation, `45°` azimuth | Tactile architectural miniature depth showcasing building forms, long sun shadows, signal gantries, and articulated buses/ambulances. |

- **Zoom & Pan rules:** Smooth damped pan/zoom in interactive replay; **camera motion locked identically across both viewports** during Synchronized Twin-Future Split-Screen. In **TMC Computer-Use Mode**, viewport is locked to `1280×800`, fixed zoom framing the entire district cleanly with zero scrollbars.
- **Arcade Diorama Isometric (`42°` elevation, `45°` azimuth):** Full-district showcase with 2-tier walnut-and-slate beveled plinth and lush corner greenbelt groves; **Hero Close-Up (`?focus=incident&zoom=4.2`)** frames the stalled truck, BRT buses, clearcoat sedans, double-yellow medians, and gantry signal heads at street detail.

---

## 3. Curated color palettes & PBR material tokens

### Theme A — Golden Hour Slate (Default Daylight & Computer-Use Theme)

| Element | Hex / Token | Material parameters (`MeshStandardMaterial`) |
|---|---|---|
| Ground / Base plate | `#C8CDD3` | `roughness: 0.95, metalness: 0.0` (matte architectural board) |
| Road asphalt | `#2B303A` | `roughness: 0.88, metalness: 0.05` + subtle procedural micro-noise normal/roughness map |
| Sidewalk & chamfered curbs (`+0.18 m`) | `#B9BFC7` | `roughness: 0.85, metalness: 0.0` |
| Lane markings / crosswalks / arrows | `#E6E9EE` | `roughness: 0.70, metalness: 0.0`, placed strictly at `y = 0.02 m` |
| Architectural blocks (3 muted tones) | `#DDD7CA`, `#CFC9BC`, `#C1BCB1` | `roughness: 0.82, metalness: 0.04`; dark window bands `#3A4352` (`roughness: 0.25`) |
| Parklets / stylized street trees | `#748E76` / `#5F7A63` | `roughness: 0.90, metalness: 0.0` |
| Cars (5 cohesive fleet tones) | `#E2E8F0`, `#B8C4D4`, `#7E8FA6`, `#536275`, `#D4CFC7` | `roughness: 0.35, metalness: 0.25`; tinted windshield `#1E2530` (`roughness: 0.12`) |
| **BRT Event Shuttle Buses** | `#0284C7` (body), `#38BDF8` (roof trim) | `roughness: 0.32, metalness: 0.18` + crisp white roof passenger pill (`30`/`42`/`54`) |
| **Emergency Ambulances** | `#F8FAFC` (body), `#DC2626` (stripe) | `roughness: 0.28, metalness: 0.15` + alternating emissive Red `#FF2424` / Blue `#2563EB` lightbar |
| **Signals (Go / Yellow / Stop)** | `#10B981` / `#F59E0B` / `#EF4444` | Emissive intensity `1.8` (triggers subtle bloom without washing out arrow shapes) |
| **Congestion Heat Tint (road overlay)** | Clear → `#F59E0B` (`<5.0 m/s & occ>0.35`) → `#DC2626` (`<3.0 m/s & occ>0.45`) | Driven strictly by **30-second rolling average speed** (eliminates red-light aliasing on paused CU frames and matches operator gating thresholds) at `y = 0.01 m` |

### Theme B — Dusk Control Room (Optional Showcase Mode)
- Twilight sky/ground (`#131722`), deep charcoal asphalt (`#1B202B`), warm interior architectural window strips (`#FBBF24` at low emissive `0.6`), soft additive headlight cones on moving vehicles, glowing red brake strips (`#FF3333`) when decelerating/halted, and crisp glowing signal bars.

---

## 4. Procedural 3D assets & zero-jank curved motion

### 4.1 Road, intersection & incident vignette builder (generated once per map from `net.xml`)
- Embed SUMO’s exact `net.xml` lane polylines and junction polygons inside the replay header so rendered roads, curbs, stop bars, and turn curves align to the centimetre with physics.
- Build exact **3-lane** approaches (`lane 0` outer Through+Right `↑↱`, `lane 1` middle Through `↑`, `lane 2` inner dedicated Protected Left bay `↰` targeting outgoing inner through `lane 1`).
- Render crisp stop bars, dashed inter-lane lines, solid left-turn pocket dividers, painted surface arrows, zebra crosswalks at every approach, and subtle hatched intersection boxes at `y = 0.02 m`.
- Place sleek dark-steel cantilevered traffic signal gantries at each approach, paired with **ground-projected glowing phase arrow bars** right behind each stop line so all 4 phases (`EW_Thru`, `EW_Left`, `NS_Thru`, `NS_Left`) plus green-age progress rings are readable instantaneously at any zoom.
- **Distinct Incident Vignettes:** Render Type B (`mid_lane`) disruptions as a **stalled box truck + striped amber barricades on `lane 0` only** (visually leaving middle through `lane 1` open for merging!), distinct from Type A (`exit`) full-width bottleneck work-zone cones and Type C (`dual`) dual-corridor alerts.

### 4.2 Multi-part instanced vehicle meshes (≤ 12 draw calls total)
Every vehicle class uses a clean beveled low-poly procedural/GLB mesh (~120–250 triangles) rendered via `THREE.InstancedMesh` (chassis base `y = 0.04 m`), **always paired with a soft dark contact-shadow quad at `y = 0.03 m`** (above `y = 0.02 m` lane markings — zero z-fighting!) so vehicles look physically grounded without burning dynamic shadow-map passes:
- **Cars (`5.0 m`):** Sculpted hood, cabin greenhouse, wheel arches, subtle headlight & brake-light emissive bars (brake lights brighten automatically when `speed < 1.0 m/s` or `dv/dt < -0.8 m/s²`).
- **BRT Buses (`11.5 m`):** Long transit coach with wrap-around dark glass band, roof HVAC pods, subtle blue-teal roof stripe, and a crisp high-contrast instanced canvas-atlas badge showing exact rider load (`30`, `42`, or `54` from `classByte` `10/11/12`).
- **Ambulances (`6.5 m`):** Box-cab rescue unit with crimson side chevron, alternating red/blue roof lightbars (2.5 Hz deterministic phase locked to `simTimeSec`), and a subtle pulsing crimson ground halo so the operator/viewer spots it immediately in heavy traffic.

### 4.3 Binary Replay v2 Container & Smooth 60 FPS Curved Motion
Linearly interpolating 1-second `(x, y)` poses makes vehicles moving `13.89 m/s` cut diagonally across `6 m` intersection curbs. We eliminate corner-cutting **while keeping SUMO strictly at `--step-length 1.0` (`1 Hz`) for 100% score invariance**:
- **Replay Container v2 (fixed 18-byte directory header):** `[0..5 magic "TRPL\x02\x00"][6..9 headerLen u32LE][10..13 poseLen u32LE][14..17 diagLen u32LE][headerZlib][poseZlib][diagZlib]`. `headerZlib` embeds exact `net.xml` lane polylines & junction polygons; `poseZlib` stores **1 Hz** packed 11-byte poses (`<HBhhHH`: `vehicleId`, `classByte [0..4=car tones, 10=bus30, 11=bus42, 12=bus54, 20=emerg]`, decimetre `x_sumo, y_sumo`, centidegree `θ_sumo` CW from `+Y_north`, `cm/s speed`; ~`660 KB` zlib-compressed for a 16-junction v3 episode). Coordinate transform: `X_three = x_sumo`, `Z_three = -y_sumo`.
- **60 FPS Polyline-Clamped Cubic Hermite + Shortest-Arc Slerp:** Between adjacent `1.0 s` samples `P0, P1` with velocity tangents `V_i = 1.0 · v_i · (sin θ_i, cos θ_i)`, evaluate `P(u) = h00(u)P0 + h10(u)V0 + h01(u)P1 + h11(u)V1`, project curved intersection steps onto the embedded `net.xml` internal-arc polyline so turns hug curbs to sub-decimetre accuracy, and interpolate yaw via shortest-arc angular slerp `Δθ = ((θ1 − θ0 + 540) % 360) − 180`. Trigger dynamic emissive brake lights using the unified rule `speed < 1.0 m/s || (v1 - v0) < -0.8` (`dv/dt < -0.8 m/s²` at 1 Hz).

---

## 5. Lighting, shadows, post-processing & 60 FPS budget

- **Lighting rig & procedural PBR (`viewer/src/materials.ts`):**
  - Procedural `PMREMGenerator` equirectangular sky-dome IBL (`dayEnv` Golden Hour / `duskEnv` Blue Hour) driving metallic clearcoat car paint, glass curtain walls, and park reflecting pools with zero extra draw calls.
  - 3-point rig: Golden Hour warm sun key (`#FFE0AD`, intensity `2.85`) casting crisp `PCFSoftShadowMap` (`4096×4096`, `shadow.bias = -0.00025`, `shadow.normalBias = 0.035`), cool opposing sky rim (`#93C5FD`, `0.55`), and hemisphere fill (`#F0F7FF` / `#8A929E`, `0.85`). Dusk shifts to moonlight key (`#A3C7FF`, `1.32`), warm horizon rim (`#F59E0B`, `0.56`), twilight hemisphere (`0.90`), emissive windows (`1.75`), additive warm streetlamp ground pools, and twin-cone vehicle headlight quads (`opacity = 0.88`).
  - Deterministic Mulberry32 PRNG generates all procedural diffuse/roughness/bump/emissive atlases (4 facade styles, weathered asphalt, sidewalk pavers, mowed botanical grass, gravel roofs, solar panels) with world-scale snapped window UVs and zero `Math.random()`.
- **Performance locks (guaranteed 60 FPS even on integrated GPUs):**
  - **Freeze static shadow maps:** Buildings, curbs, sidewalks, and trees render shadows once on map load (`renderer.shadowMap.autoUpdate = false; renderer.shadowMap.needsUpdate = true`). Moving vehicles use ultra-fast instanced contact-shadow quads at `y = 0.03 m`, eliminating per-frame shadow-map redraws.
  - **Tone mapping & selective bloom:** `renderer.toneMapping = THREE.ACESFilmicToneMapping` (`exposure = 1.15`) + `EffectComposer` with `RenderPass` → subtle `UnrealBloomPass(strength=0.16, radius=0.35, threshold=0.88)` → `OutputPass`. Only high-emissive signals, brake lights, and emergency sirens bloom; road markings and HUD stay razor-sharp.
  - **Hard rendering budgets:** `pixelRatio = Math.min(window.devicePixelRatio, 2)`, `< 45` total WebGL draw calls for a 16-junction district, `< 4 ms` GPU frame time at 300 active vehicles.
  - **Deterministic Computer-Use rendering profile:** Fixed `1280×800`, pinned webfont (`Inter` + `JetBrains Mono` bundled locally), animation timers derived strictly from `simTimeSec` (zero `performance.now()` flicker), and a clean non-bloom fallback tested under headless Chromium/SwiftShader so automated Playwright Computer-Use evaluations are 100% reproducible.

---

## 6. Interactive Replay UI & TMC Computer-Use Console UX

### 6.1 Synchronized Twin-Future Replay Viewer (`viewer/`)
- **Top Control Strip (minimal dark frosted bar, 44 px tall):**
  - Mode pill (`Candidate vs Starter` | `Ordinary vs Disrupted Twin`) with locked split-screen divider.
  - Simulation clock (`MM:SS / 28:00`) + live KPI chips (`R`, `Car s`, `Bus s`, `Emerg s`, `Outside Queue`).
  - Playback speed (`0.5×`, `1×`, `2×`, `4×`, `8×`), instant `-30 s` rewind, and timeline markers: **Incident Onset**, **First Action Divergence**, **First Turn-Pocket Spillback**, **Emergency Dispatch**.
- **Contextual Junction Inspector Drawer (click any junction):**
  - Compact tabular breakdown of `M1` (lane `n/q/v/occ/outsidePeople`), `M2` (bus load & emergency ETA), `M3` (pinch/2-hop spillback flags), `M4` (current phase, age, legal next set), and `M5` (chosen action vs. reference action).
  - Map-edge boundary counters displaying exact pending `outsidePeople` queues when an entry backs up off-screen.

### 6.2 3D TMC Computer-Use Operator Console (`computer-use/`)
Designed so both **human players** and **vision/pointer Computer-Use agents** can operate cleanly from static `1280×800` screenshots without hover-only hidden state, with **minimum `44×44 px` screen-space hitboxes** on every clickable junction and road block:
- **Always-visible visual cues on the 3D map:**
  - Every road link renders its **30-second rolling-speed** surface tint (so stopped normal red-light queues never look like stalled incidents!) plus a subtle floating speed/occupancy pill on links `< 5 m/s`.
  - Disrupted/stalled lanes display unmistakable Type A/B/C incident vignettes (stalled box truck + amber-red chevrons on the affected lane).
  - Active operator controls show crisp persistent map badges with live slot counters: **Teal `EW`/`NS` Directional Priority chevrons** over active junctions (hard cap **`K = 3` active slots**, favoring the chosen axis + its transit/emergencies with `+2.0` hold while suppressing the perpendicular axis to `0.40×`), and **Amber-striped `GATE` brackets** around active bottleneck edges (hard cap **`M = 2` active gates**).
- **Bottom Operator Action Dock (68 px tall, zero overlap with map):**
  - Window progress indicator (`Window 3 / 6 · t = 09:00`), remaining click budget (`2 / 4 clicks left`), active slot pills (`DIR: 2/3`, `GATES: 1/2`), active tool toggle (`Favor EW` | `Favor NS` | `Declare/Clear Bottleneck` | `Inspect`), and high-contrast primary button **`Advance 180 s →`**.
  - Clicking a road block or junction applies the toggle immediately with clear visual confirmation; clicking **`Advance 180 s →`** steps `libsumo` forward 180 s (~100 ms) and pauses cleanly at the next checkpoint (or shows final score summary after clearance). All animations (strobes, chevrons, pulses) freeze deterministically to `simTimeSec` at each pause.

---

## 7. Visual & rendering acceptance tests

1. **Curved-turn accuracy test:** Render a protected left-turn clip at 60 FPS and assert zero vehicle-curb overlap or diagonal corner-cutting across all 4 approaches.
2. **Frame-rate & draw-call budget test:** 16-junction v3 episode with ≥ 250 active vehicles must stay `< 45` draw calls and `≥ 55 FPS` on standard desktop browser.
3. **Score invariance test:** Verify that scrubbing, changing speed, toggling themes, or running headless produces identical action hashes and episode scores.
4. **CSP & isolation test:** Strict Content-Security-Policy (`script-src 'self'`, zero `eval`, zero external network requests) verifying the viewer renders purely from binary/JSON data payloads.
5. **Computer-Use visual determinism test:** Run a fixed Playwright click script twice in fresh `1280×800` Chromium sessions; assert identical event logs, identical final scores, and near-identical (`< 0.1%` pixel diff) checkpoint screenshots.
