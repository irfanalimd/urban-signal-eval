import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import type { IncidentEvent, NetMeta, NetPolyline } from "./replay.js";
import { buildWorld, type WorldHandles } from "./world.js";
import { VehicleFleet } from "./vehicles.js";
import { createStudioEnv } from "./materials.js";

export type CameraPreset = "top" | "iso";

export class DioramaScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.OrthographicCamera;
  readonly world: WorldHandles;
  readonly fleet = new VehicleFleet();
  private composer: EffectComposer | null = null;
  private keyLight: THREE.DirectionalLight;
  private rimLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private dayEnv: THREE.Texture | null;
  private duskEnv: THREE.Texture | null;
  private preset: CameraPreset = "top";
  private zoom = 1.0;
  private panX = 0;
  private panZ = 0;
  private dusk = false;
  private deterministic: boolean;
  private disposed = false;

  constructor(
    container: HTMLElement,
    meta: NetMeta,
    polylines: Record<string, NetPolyline>,
    junctionPolygons: Record<string, Array<[number, number]>>,
    incidents: IncidentEvent[],
    deterministic = false,
  ) {
    this.deterministic = deterministic;
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: "high-performance",
      preserveDrawingBuffer: true,
    });
    this.renderer.setPixelRatio(deterministic ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.03;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.setSize(container.clientWidth || 1280, container.clientHeight || 800);
    container.appendChild(this.renderer.domElement);

    // Procedural PMREM studio sky-dome reflections (zero extra draw calls, strictly local)
    this.dayEnv = createStudioEnv(this.renderer, false);
    this.duskEnv = createStudioEnv(this.renderer, true);
    if (this.dayEnv) this.scene.environment = this.dayEnv;
    this.scene.environmentIntensity = 0.48;

    this.scene.background = new THREE.Color(0xd0d4da);
    this.camera = new THREE.OrthographicCamera(-200, 200, 150, -150, 1, 2500);

    const maxAniso = this.renderer.capabilities.getMaxAnisotropy?.() ?? 4;
    this.world = buildWorld(meta, polylines, junctionPolygons, incidents, maxAniso);

    // 3-point architectural studio lighting rig: 4096x4096 frozen key shadow + sky rim + hemisphere fill
    const diagonal = Math.hypot(this.world.spanX, this.world.spanZ);
    const shadowHalf = diagonal * 0.51;
    const key = new THREE.DirectionalLight(0xffdfac, 4.25);
    // Raking, screen-left sunlight. Keep the whole board inside the shadow volume.
    key.position.set(-0.88, 0.76, 0.45).normalize().multiplyScalar(diagonal).add(this.world.center);
    key.target.position.copy(this.world.center);
    key.castShadow = true;
    key.shadow.mapSize.set(4096, 4096);
    key.shadow.bias = -0.00018;
    key.shadow.normalBias = 0.06;
    key.shadow.camera.left = -shadowHalf;
    key.shadow.camera.right = shadowHalf;
    key.shadow.camera.top = shadowHalf;
    key.shadow.camera.bottom = -shadowHalf;
    key.shadow.camera.near = 10;
    key.shadow.camera.far = diagonal * 1.65;
    this.scene.add(key);
    this.scene.add(key.target);

    const rim = new THREE.DirectionalLight(0x95bdec, 0.72);
    rim.position.set(this.world.center.x + 290, 110, this.world.center.z - 115);
    rim.target.position.copy(this.world.center);
    this.scene.add(rim, rim.target);

    const hemi = new THREE.HemisphereLight(0xe1ecff, 0x9c8b73, 0.85);
    this.scene.add(hemi);
    this.keyLight = key;
    this.rimLight = rim;
    this.hemiLight = hemi;

    this.scene.add(this.world.group);
    this.scene.add(this.fleet.group);
    this.renderer.shadowMap.needsUpdate = true;

    if (!deterministic && this.renderer.extensions.has("EXT_color_buffer_float")) {
      try {
        // The composer normally drops canvas antialiasing. Multisample only
        // its scene target, never the blur buffers. Keep distant road paint crisp.
        const gl = this.renderer.getContext() as WebGL2RenderingContext;
        const samples = gl.getInternalformatParameter(
          gl.RENDERBUFFER,
          gl.RGBA16F,
          gl.SAMPLES,
        ) as Int32Array;
        const limit = this.renderer.getPixelRatio() > 1 ? 2 : 4;
        const aa = Array.from(samples).find((n) => n <= limit) ?? 0;
        const comp = new EffectComposer(this.renderer);
        comp.readBuffer.samples = aa;
        comp.addPass(new RenderPass(this.scene, this.camera));
        // Only the narrow halo is wanted at this scale. Drop the four broad
        // blur levels from the stock pass and release their texture bindings.
        const bloom = new UnrealBloomPass(this.renderer.getSize(new THREE.Vector2()), 0.18, 0.38, 0.86);
        bloom.nMips = 1;
        for (let i = 1; i < bloom.bloomTintColors.length; i++) {
          bloom.bloomTintColors[i]!.setScalar(0);
          bloom.compositeMaterial.uniforms["blurTexture" + (i + 1)]!.value = null;
        }
        comp.addPass(bloom);
        const output = new OutputPass();
        output.needsSwap = false; // always writes directly to the canvas
        comp.addPass(output);
        this.composer = comp;
        // Preserve the scene and every post-processing draw in the frame count.
        this.scene.onAfterRender = (renderer) => {
          renderer.info.autoReset = false;
        };
      } catch {
        this.composer = null;
      }
    }

    this.applyCamera();
    this.resize(container.clientWidth || 1280, container.clientHeight || 800);
  }

  getCameraState() {
    return { preset: this.preset, zoom: this.zoom, panX: this.panX, panZ: this.panZ };
  }

  syncCameraState(state: { preset: CameraPreset; zoom: number; panX: number; panZ: number }) {
    this.preset = state.preset;
    this.zoom = state.zoom;
    this.panX = state.panX;
    this.panZ = state.panZ;
    this.applyCamera();
  }

  setPreset(preset: CameraPreset) {
    this.preset = preset;
    this.applyCamera();
  }

  setZoom(zoom: number) {
    this.zoom = Math.max(0.55, Math.min(14.0, zoom));
    this.applyCamera();
  }

  focusAt(xThree: number, zThree: number) {
    this.panX = xThree - this.world.center.x;
    this.panZ = zThree - this.world.center.z;
    this.applyCamera();
  }

  panBy(dx: number, dz: number) {
    this.panX += dx;
    this.panZ += dz;
    this.applyCamera();
  }

  zoomBy(factor: number) {
    this.setZoom(this.zoom * factor);
  }

  setDusk(dusk: boolean) {
    this.dusk = dusk;
    this.scene.background = new THREE.Color(dusk ? 0x151e2e : 0xd4d8de);
    if (dusk && this.duskEnv) this.scene.environment = this.duskEnv;
    else if (!dusk && this.dayEnv) this.scene.environment = this.dayEnv;
    this.scene.environmentIntensity = dusk ? 0.7 : 0.48;
    this.keyLight.color.setHex(dusk ? 0x9bbdff : 0xffdfac);
    this.keyLight.intensity = dusk ? 2.2 : 4.25;
    this.rimLight.color.setHex(dusk ? 0xffbe72 : 0x95bdec);
    this.rimLight.intensity = dusk ? 0.52 : 0.72;
    this.hemiLight.color.setHex(dusk ? 0x5c77a3 : 0xe1ecff);
    this.hemiLight.groundColor.setHex(dusk ? 0x1d293d : 0x9c8b73);
    this.hemiLight.intensity = dusk ? 0.9 : 0.85;
    this.renderer.toneMappingExposure = dusk ? 1.13 : 1.03;
    this.world.applyTheme(dusk);
    this.fleet.setDusk(dusk);
  }

  isDusk() {
    return this.dusk;
  }

  resize(width: number, height: number) {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    this.renderer.setSize(w, h);
    if (this.composer) this.composer.setSize(w, h);
    this.applyCamera(w, h);
  }

  private applyCamera(w?: number, h?: number) {
    const size = this.renderer.getSize(new THREE.Vector2());
    const width = w ?? (size.x || 1280);
    const height = h ?? (size.y || 800);
    const aspect = width / height;
    const padFactor = this.preset === "iso" ? 0.56 : 0.59;
    const effW = this.preset === "iso" ? (this.world.spanX + this.world.spanZ) * 0.68 : this.world.spanX;
    const effH =
      this.preset === "iso" ? (this.world.spanX + this.world.spanZ) * 0.48 : this.world.spanZ * 0.96;
    const baseHalfH = Math.max(effH * padFactor, (effW * padFactor) / Math.max(0.5, aspect)) / this.zoom;
    this.camera.left = -baseHalfH * aspect;
    this.camera.right = baseHalfH * aspect;
    this.camera.top = baseHalfH;
    this.camera.bottom = -baseHalfH;
    this.camera.updateProjectionMatrix();

    const target = new THREE.Vector3(
      this.world.center.x + this.panX,
      0,
      this.world.center.z + this.panZ,
    );
    const elev = ((this.preset === "top" ? 64 : 42) * Math.PI) / 180;
    const azim = ((this.preset === "top" ? 0 : 45) * Math.PI) / 180;
    // At large offsets even a tall board must stay behind the near plane.
    const dist = Math.max(620, Math.hypot(this.world.spanX, this.world.spanZ) * 0.8);
    this.camera.position.set(
      target.x + dist * Math.cos(elev) * Math.sin(azim),
      dist * Math.sin(elev),
      target.z + dist * Math.cos(elev) * Math.cos(azim),
    );
    this.camera.lookAt(target);
    this.camera.updateMatrixWorld();
  }

  projectToScreen(xThree: number, zThree: number, y = 0.2): [number, number] {
    const size = this.renderer.getSize(new THREE.Vector2());
    const v = new THREE.Vector3(xThree, y, zThree).project(this.camera);
    return [(v.x * 0.5 + 0.5) * size.x, (-v.y * 0.5 + 0.5) * size.y];
  }

  render() {
    if (this.disposed) return;
    try {
      if (this.composer && !this.deterministic && this.dusk) this.composer.render();
      else this.renderer.render(this.scene, this.camera);
    } finally {
      this.renderer.info.autoReset = true;
    }
  }

  drawCalls(): number {
    return this.renderer.info.render.calls;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    // Scenario changes replace the whole scene. Dispose even the disabled dusk
    // meshes and inactive incidents, and release each shared asset only once.
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    const textures = new Set<THREE.Texture>();
    this.scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      geometries.add(obj.geometry);
      const list = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const material of list) materials.add(material);
      if (obj instanceof THREE.InstancedMesh) obj.dispose();
    });
    for (const material of materials) {
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture) textures.add(value);
      }
      material.dispose();
    }
    for (const geometry of geometries) geometry.dispose();
    for (const texture of textures) texture.dispose();
    this.scene.environment = null;
    for (const env of [this.dayEnv, this.duskEnv]) {
      // PMREM outputs own a framebuffer as well as the sampled texture.
      if (env?.renderTarget) env.renderTarget.dispose();
      else env?.dispose();
    }
    this.dayEnv = this.duskEnv = null;
    this.keyLight.shadow.dispose();
    if (this.composer) {
      for (const pass of this.composer.passes) {
        if (pass instanceof UnrealBloomPass) pass.materialHighPassFilter.dispose();
        pass.dispose();
      }
      this.composer.dispose();
      this.composer = null;
    }
    this.scene.clear();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}
