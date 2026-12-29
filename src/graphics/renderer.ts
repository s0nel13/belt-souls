import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { clamp, clampDelta, lerp, VISUAL_CONSTANTS } from '../core/constants';
import type { Vec3 } from '../core/types';
import { MaterialLibrary } from './materials';
import { SkyDome } from './sky';
import { ProceduralTextures } from './textures';

export interface FlameSource {
  readonly position: Vec3;
  readonly baseIntensity: number;
  readonly phaseOffset: number;
}

export interface SceneRendererOptions {
  readonly canvas?: HTMLCanvasElement;
  readonly width?: number;
  readonly height?: number;
  readonly bloomEnabled?: boolean;
}

// Angled eclipse key light offset from the player so walls, columns,
// balustrades, knights and the boss cast crisp readable 3D side shadows.
const MOON_OFFSET = new THREE.Vector3(18, 28, -24);
const FLAME_REST_INTENSITY = 5.2;
const FLAME_SOURCE_REFERENCE_INTENSITY = 2.7;

const VIGNETTE_SHADER = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uStrength: { value: 0.16 },
    uInner: { value: 0.52 },
    uOuter: { value: 1.05 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uStrength;
    uniform float uInner;
    uniform float uOuter;
    varying vec2 vUv;

    void main() {
      vec4 texel = texture2D(tDiffuse, vUv);
      vec3 color = clamp(texel.rgb, vec3(0.0), vec3(4.0));
      vec2 centered = (vUv - vec2(0.5)) * vec2(1.0, 0.94);
      float dist = length(centered);
      float vig = 1.0 - smoothstep(uInner, uOuter, dist);
      color *= mix(1.0 - clamp(uStrength, 0.0, 1.0), 1.0, vig);
      gl_FragColor = vec4(color, texel.a);
    }
  `,
};

export class SceneRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly textures: ProceduralTextures;
  readonly materials: MaterialLibrary;
  readonly sky: SkyDome;
  readonly moonLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;
  readonly rimLight: THREE.DirectionalLight;
  readonly flameLight: THREE.PointLight;

  private readonly moonTarget: THREE.Object3D;
  private readonly envRenderTarget: THREE.WebGLRenderTarget;
  private readonly composer: EffectComposer;
  private readonly renderPass: RenderPass;
  private readonly bloomPass: UnrealBloomPass;
  private readonly outputPass: OutputPass;
  private readonly vignettePass: ShaderPass;

  private readonly fogP1Color = new THREE.Color(VISUAL_CONSTANTS.FOG_P1_COLOR);
  private readonly fogP2Color = new THREE.Color(VISUAL_CONSTANTS.FOG_P2_COLOR);
  private readonly moonP1Color = new THREE.Color(0xe2eaf6);
  private readonly moonP2Color = new THREE.Color(0xe87b64);
  private readonly hemiSkyP1Color = new THREE.Color(0x9aaec8);
  private readonly hemiSkyP2Color = new THREE.Color(0x5a2a2e);
  private readonly hemiGroundP1Color = new THREE.Color(0x3c3430);
  private readonly hemiGroundP2Color = new THREE.Color(0x221212);
  private readonly rimP1Color = new THREE.Color(0xa4c0e6);
  private readonly rimP2Color = new THREE.Color(0xc84a38);

  private bloomEnabled: boolean;
  private phase2Factor = 0;
  private pixelRatio = 1;
  private elapsedSec = 0;
  private lastElapsedSec = -1;
  private flameInitialized = false;

  constructor(options: SceneRendererOptions = {}) {
    const win = typeof window !== 'undefined' ? window : null;
    const fallbackWidth = win && win.innerWidth > 0 ? win.innerWidth : 1280;
    const fallbackHeight = win && win.innerHeight > 0 ? win.innerHeight : 720;
    const width =
      options.width !== undefined && Number.isFinite(options.width) && options.width > 0
        ? options.width
        : fallbackWidth;
    const height =
      options.height !== undefined && Number.isFinite(options.height) && options.height > 0
        ? options.height
        : fallbackHeight;

    const rawDpr = win && Number.isFinite(win.devicePixelRatio) ? win.devicePixelRatio : 1;
    this.pixelRatio = clamp(rawDpr, 1, 2);

    this.renderer = new THREE.WebGLRenderer({
      canvas: options.canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(width, height, false);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = VISUAL_CONSTANTS.TONE_MAPPING_EXPOSURE;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.setClearColor(VISUAL_CONSTANTS.FOG_P1_COLOR, 1);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(
      VISUAL_CONSTANTS.FOG_P1_COLOR,
      VISUAL_CONSTANTS.FOG_P1_DENSITY,
    );

    // Procedural neutral studio IBL so metals and stone read with proper PBR reflectance.
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const roomEnvironment = new RoomEnvironment();
    this.envRenderTarget = pmrem.fromScene(roomEnvironment, 0.04);
    roomEnvironment.dispose();
    this.scene.environment = this.envRenderTarget.texture;
    this.scene.environmentIntensity = 0.72;
    pmrem.dispose();

    this.textures = new ProceduralTextures();
    this.materials = new MaterialLibrary(this.textures);
    this.sky = new SkyDome();
    this.scene.add(this.sky.mesh);

    // 1. Shadow-casting eclipse key light (angled, follows player XZ).
    this.moonLight = new THREE.DirectionalLight(0xe2eaf6, 2.55);
    this.moonLight.name = 'MoonLight';
    this.moonLight.castShadow = true;
    this.moonLight.shadow.mapSize.set(
      VISUAL_CONSTANTS.SHADOW_MAP_SIZE,
      VISUAL_CONSTANTS.SHADOW_MAP_SIZE,
    );
    this.moonLight.shadow.bias = -0.0004;
    this.moonLight.shadow.normalBias = 0.035;
    this.moonLight.shadow.camera.left = -26;
    this.moonLight.shadow.camera.right = 26;
    this.moonLight.shadow.camera.top = 26;
    this.moonLight.shadow.camera.bottom = -26;
    this.moonLight.shadow.camera.near = 1;
    this.moonLight.shadow.camera.far = 140;
    this.moonLight.shadow.camera.updateProjectionMatrix();
    this.moonLight.position.copy(MOON_OFFSET);
    this.moonTarget = new THREE.Object3D();
    this.moonTarget.name = 'MoonTarget';
    this.moonLight.target = this.moonTarget;
    this.scene.add(this.moonTarget);
    this.scene.add(this.moonLight);

    // 2. Ambient hemisphere fill (eliminates black shadows with gothic contrast).
    this.hemiLight = new THREE.HemisphereLight(0x9aaec8, 0x3c3430, 1.15);
    this.hemiLight.name = 'HemisphereLight';
    this.scene.add(this.hemiLight);

    // 3. Shadowless opposing rim light so dark armor silhouettes pop.
    this.rimLight = new THREE.DirectionalLight(0xa4c0e6, 0.95);
    this.rimLight.name = 'RimLight';
    this.rimLight.position.set(-16, 12, 20);
    this.scene.add(this.rimLight);

    // 4. Single pooled warm flame light (nearest active FlameSource).
    this.flameLight = new THREE.PointLight(0xff7e2e, FLAME_REST_INTENSITY, 22, 1.4);
    this.flameLight.name = 'FlameLight';
    this.flameLight.position.set(0, 1.4, 4);
    this.scene.add(this.flameLight);

    // HDR composer: HalfFloat target preserves emissive > 1.0 before bloom.
    const hdrTarget = new THREE.WebGLRenderTarget(
      Math.max(1, Math.round(width * this.pixelRatio)),
      Math.max(1, Math.round(height * this.pixelRatio)),
      {
        type: THREE.HalfFloatType,
        samples: 4,
      },
    );
    hdrTarget.texture.name = 'SceneRenderer.hdrTarget';

    this.composer = new EffectComposer(this.renderer, hdrTarget);
    this.composer.setSize(width, height);

    const placeholderCamera = new THREE.PerspectiveCamera(60, width / height, 0.1, 500);
    this.renderPass = new RenderPass(this.scene, placeholderCamera);
    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(width, height), 0.36, 0.32, 0.95);
    this.outputPass = new OutputPass();
    this.vignettePass = new ShaderPass(VIGNETTE_SHADER);

    // Render HDR -> bloom -> tone map/sRGB output -> subtle display-space vignette.
    this.composer.addPass(this.renderPass);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(this.outputPass);
    this.composer.addPass(this.vignettePass);

    this.bloomEnabled = options.bloomEnabled ?? true;
    this.bloomPass.enabled = this.bloomEnabled;
    this.applyPhase2Visuals(0);
  }

  getActiveDynamicLightCount(): number {
    let count = 0;
    this.scene.traverse((object) => {
      if (object instanceof THREE.Light && object.visible) {
        count++;
      }
    });
    return count;
  }

  setBloomEnabled(enabled: boolean): void {
    this.bloomEnabled = enabled === true;
    this.bloomPass.enabled = this.bloomEnabled;
  }

  isBloomEnabled(): boolean {
    return this.bloomEnabled;
  }

  setPhase2Factor(factor: number): void {
    this.applyPhase2Visuals(clamp(factor, 0, 1));
  }

  private applyPhase2Visuals(factor: number): void {
    this.phase2Factor = factor;

    const fog = this.scene.fog;
    if (fog instanceof THREE.FogExp2) {
      fog.color.copy(this.fogP1Color).lerp(this.fogP2Color, factor);
      fog.density = lerp(
        VISUAL_CONSTANTS.FOG_P1_DENSITY,
        VISUAL_CONSTANTS.FOG_P2_DENSITY,
        factor,
      );
    }

    this.moonLight.color.copy(this.moonP1Color).lerp(this.moonP2Color, factor);
    this.moonLight.intensity = lerp(2.55, 2.1, factor);

    this.hemiLight.color.copy(this.hemiSkyP1Color).lerp(this.hemiSkyP2Color, factor);
    this.hemiLight.groundColor
      .copy(this.hemiGroundP1Color)
      .lerp(this.hemiGroundP2Color, factor);
    this.hemiLight.intensity = lerp(1.15, 0.88, factor);

    this.rimLight.color.copy(this.rimP1Color).lerp(this.rimP2Color, factor);
    this.rimLight.intensity = lerp(0.95, 1.15, factor);
  }

  updateLights(playerPos: Vec3, flames: readonly FlameSource[], elapsedSec: number): void {
    const px = Number.isFinite(playerPos.x) ? playerPos.x : 0;
    const pz = Number.isFinite(playerPos.z) ? playerPos.z : 0;
    const time = Number.isFinite(elapsedSec) ? elapsedSec : 0;
    const dt = this.lastElapsedSec >= 0 ? clampDelta(time - this.lastElapsedSec) : 0;
    this.lastElapsedSec = time;
    this.elapsedSec = time;

    // Moon shadow frustum tracks the player's XZ position.
    this.moonTarget.position.set(px, 0, pz);
    this.moonLight.position.set(px + MOON_OFFSET.x, MOON_OFFSET.y, pz + MOON_OFFSET.z);

    // Find nearest flame source to the player (zero allocations).
    let nearest: FlameSource | null = null;
    let bestDistSq = Number.POSITIVE_INFINITY;
    for (let i = 0; i < flames.length; i++) {
      const source = flames[i];
      if (!source) continue;
      const fx = source.position.x;
      const fz = source.position.z;
      if (!Number.isFinite(fx) || !Number.isFinite(fz)) continue;
      const dx = fx - px;
      const dz = fz - pz;
      const distSq = dx * dx + dz * dz;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        nearest = source;
      }
    }

    let targetX = this.flameLight.position.x;
    let targetY = this.flameLight.position.y;
    let targetZ = this.flameLight.position.z;
    let targetIntensity = 0;

    if (nearest) {
      targetX = Number.isFinite(nearest.position.x) ? nearest.position.x : px;
      targetY = Number.isFinite(nearest.position.y) ? nearest.position.y : 1.4;
      targetZ = Number.isFinite(nearest.position.z) ? nearest.position.z : pz;
      const phase = Number.isFinite(nearest.phaseOffset) ? nearest.phaseOffset : 0;
      const base = Number.isFinite(nearest.baseIntensity)
        ? Math.max(0, nearest.baseIntensity)
        : FLAME_SOURCE_REFERENCE_INTENSITY;
      const flicker =
        0.86 + 0.1 * Math.sin(time * 11.3 + phase) + 0.04 * Math.sin(time * 23.7 + phase * 1.7);
      const intensityScale = FLAME_REST_INTENSITY / FLAME_SOURCE_REFERENCE_INTENSITY;
      targetIntensity = Math.max(0, base * intensityScale * flicker);
    }

    if (!this.flameInitialized) {
      this.flameLight.position.set(targetX, targetY, targetZ);
      this.flameLight.intensity = targetIntensity;
      this.flameInitialized = true;
    } else if (dt > 0) {
      const posLerp = 1 - Math.exp(-9 * dt);
      const intensityLerp = 1 - Math.exp(-12 * dt);
      this.flameLight.position.x += (targetX - this.flameLight.position.x) * posLerp;
      this.flameLight.position.y += (targetY - this.flameLight.position.y) * posLerp;
      this.flameLight.position.z += (targetZ - this.flameLight.position.z) * posLerp;
      this.flameLight.intensity += (targetIntensity - this.flameLight.intensity) * intensityLerp;
      if (this.flameLight.intensity < 0.001) {
        this.flameLight.intensity = 0;
      }
    }
  }

  render(camera: THREE.Camera): void {
    this.sky.update(camera.position, this.phase2Factor, this.elapsedSec, !this.bloomEnabled);

    if (this.bloomEnabled) {
      this.renderPass.camera = camera;
      this.composer.render();
    } else {
      this.renderer.render(this.scene, camera);
    }
  }

  resize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));

    const win = typeof window !== 'undefined' ? window : null;
    const rawDpr = win && Number.isFinite(win.devicePixelRatio) ? win.devicePixelRatio : 1;
    this.pixelRatio = clamp(rawDpr, 1, 2);

    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(w, h, false);
    this.composer.setPixelRatio(this.pixelRatio);
    this.composer.setSize(w, h);
  }

  dispose(): void {
    this.scene.remove(this.sky.mesh);
    this.sky.dispose();

    this.bloomPass.dispose();
    this.outputPass.dispose();
    this.vignettePass.dispose();
    this.renderPass.dispose();
    this.composer.dispose();

    this.materials.dispose();
    this.textures.dispose();

    if (this.moonLight.shadow.map) {
      this.moonLight.shadow.map.dispose();
    }
    this.scene.remove(
      this.moonLight,
      this.moonTarget,
      this.hemiLight,
      this.rimLight,
      this.flameLight,
    );

    this.scene.environment = null;
    this.envRenderTarget.dispose();
    this.renderer.dispose();
  }
}
