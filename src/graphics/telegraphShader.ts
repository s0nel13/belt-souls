import * as THREE from 'three';
import { BOSS_CONSTANTS, LEVEL_CONSTANTS, clamp } from '../core/constants';
import type { Vec3 } from '../core/types';

/**
 * Floor telegraph for the boss belt AoE slam.
 * A flat polygon-offset plane at y = 0.04 with a custom NaN-safe sector
 * shader clipped to ±uArcRad/2 around local +Z (boss forward). Defaults to a
 * full-arena circle (18 m radius) centered on the boss arena.
 * Modes:
 *   NONE   — discarded / hidden
 *   WINDUP — dark-crimson full-arena veil with contracting tension rings
 *   HOLD   — pulsing crimson veil + jagged arena rim + contracting rings
 *   SNAP   — sharp bright crimson rim + luminous floor pulse
 *   STRIKE — fast expanding fiery shockwave sweeping center -> arena rim
 */

export type TelegraphMode = 'NONE' | 'WINDUP' | 'HOLD' | 'SNAP' | 'STRIKE';

const FLOOR_Y = 0.04;
const BASE_RADIUS = LEVEL_CONSTANTS.ARENA_RADIUS;

const MODE_VALUES: Readonly<Record<TelegraphMode, number>> = Object.freeze({
  NONE: 0,
  WINDUP: 1,
  HOLD: 2,
  SNAP: 3,
  STRIKE: 4,
});

const VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;

  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uArcRad;
  uniform float uMode;
  uniform float uIntensity;
  uniform float uPulse;

  varying vec2 vUv;

  const float PI = 3.141592653589793;

  float hash21(vec2 p) {
    vec2 q = fract(p * vec2(123.34, 456.21));
    q += dot(q, q + 45.32);
    return fract(q.x * q.y);
  }

  float valueNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  float fbm(vec2 p) {
    float sum = 0.0;
    float amp = 0.5;
    mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
    for (int i = 0; i < 4; i++) {
      sum += amp * valueNoise(p);
      p = rot * p * 2.03 + vec2(17.1, 9.3);
      amp *= 0.5;
    }
    return clamp(sum, 0.0, 1.0);
  }

  void main() {
    float mode = clamp(uMode, 0.0, 4.0);
    if (mode < 0.5) discard;

    float time = clamp(uTime, 0.0, 1000.0);
    float prog = clamp(uPulse, 0.0, 1.0);
    float strength = clamp(uIntensity, 0.0, 4.0);
    float arcRad = clamp(uArcRad, 0.05, 2.0 * PI);

    vec2 p = clamp(vUv, 0.0, 1.0) * 2.0 - 1.0;
    float r = length(p);
    vec2 pd = p + vec2(1e-5, 1e-5);
    float ang = atan(pd.x, pd.y);
    float absAng = abs(ang);

    float halfArc = arcRad * 0.5;
    float fullCircle = step(PI - 0.03, halfArc);
    float angMask = mix(
      1.0 - smoothstep(halfArc - 0.05, halfArc + 0.015, absAng),
      1.0,
      fullCircle
    );

    // Jagged procedural arena rim with slow crawl.
    float n1 = fbm(vec2(ang * 2.6, r * 4.2) + vec2(time * 0.12, -time * 0.34));
    float n2 = valueNoise(vec2(ang * 9.0, r * 7.0) + vec2(-time * 0.5, time * 0.25));
    float rim = 0.955 + (n1 - 0.5) * 0.05 + (n2 - 0.5) * 0.028;
    rim = clamp(rim, 0.90, 0.992);

    float radialMask = 1.0 - smoothstep(rim - 0.022, rim + 0.004, r);
    float outerContour =
      smoothstep(rim - 0.044, rim - 0.012, r) *
      (1.0 - smoothstep(rim - 0.004, rim + 0.010, r));
    float sideContour =
      (1.0 - fullCircle) *
      (1.0 - smoothstep(0.0, 0.032, abs(absAng - (halfArc - 0.02)))) *
      smoothstep(0.05, 0.11, r) *
      radialMask;
    float baseMask = clamp(angMask * radialMask, 0.0, 1.0);

    // Perimeter notches reinforce "the whole arena is the danger zone".
    float rimNotches = smoothstep(
      0.72,
      0.98,
      valueNoise(vec2(ang * 24.0, 4.0) + vec2(0.0, time * 0.35))
    );

    vec3 color = vec3(0.0);
    float alpha = 0.0;

    if (mode < 1.5) {
      // WINDUP: subtle dark-crimson veil across all 18 m + contracting rings.
      float fade = smoothstep(0.0, 1.0, prog);
      float pulse = 0.5 + 0.5 * sin(time * (3.4 + 1.4 * strength));
      float ringR = mix(0.90, 0.20, prog);
      float ring = exp(-abs(r - ringR) * 20.0);
      float ring2 = exp(-abs(r - ringR * 0.68) * 26.0) * 0.6;
      vec3 cDark = vec3(0.34, 0.025, 0.035);
      vec3 cCrimson = vec3(1.0, 0.118, 0.165);
      float heat = clamp(n1 * 0.42 + ring * 0.8 + prog * 0.22, 0.0, 1.0);
      color = mix(cDark, cCrimson, heat) * (0.65 + 0.4 * pulse);
      color += cCrimson * outerContour * (0.9 + 0.4 * pulse) * (0.7 + 0.6 * rimNotches);
      float veil = (1.0 - smoothstep(0.1, rim, r)) * (0.55 + 0.45 * n1);
      float a =
        veil * 0.40 +
        ring * 0.38 +
        ring2 * 0.22 +
        outerContour * 0.68 * (0.6 + 0.5 * rimNotches);
      alpha =
        baseMask *
        clamp(a, 0.0, 1.0) *
        fade *
        (0.78 + 0.22 * pulse) *
        (0.8 + 0.2 * strength);
    } else if (mode < 2.5) {
      // HOLD: pulsing dark-crimson veil + jagged arena rim + contracting rings.
      float pulseWave = 0.5 + 0.5 * sin(time * (4.8 + 2.4 * strength) - prog * 5.0);
      float ringR = mix(0.92, 0.18, prog);
      float ring = exp(-abs(r - ringR) * 22.0);
      float innerRing = exp(-abs(r - ringR * 0.74) * 30.0) * 0.65;
      float ring3 = exp(-abs(r - ringR * 0.42) * 34.0) * 0.35 * smoothstep(0.25, 0.6, prog);
      vec3 cDeep = vec3(0.42, 0.035, 0.045);
      vec3 cCrimson = vec3(1.0, 0.118, 0.165);
      vec3 cAmber = vec3(1.0, 0.46, 0.28);
      float heat = clamp(
        ring * 0.85 + innerRing + n1 * 0.32 + prog * 0.25,
        0.0,
        1.0
      );
      color = mix(cDeep, cCrimson, heat) * (0.72 + 0.55 * pulseWave);
      color += mix(cCrimson, cAmber, 0.35) * ring * 0.8;
      color += cCrimson * outerContour * (1.25 + 0.65 * pulseWave) * (0.7 + 0.55 * rimNotches);
      color += cCrimson * sideContour * 0.8;
      float veil = (1.0 - smoothstep(0.1, rim, r)) * (0.5 + 0.5 * n1);
      float a =
        veil * 0.42 +
        ring * 0.44 +
        innerRing * 0.28 +
        ring3 * 0.16 +
        outerContour * 0.78 * (0.65 + 0.45 * rimNotches) +
        sideContour * 0.50;
      alpha =
        baseMask *
        clamp(a, 0.0, 1.0) *
        (0.72 + 0.34 * pulseWave) *
        clamp(0.65 + 0.45 * strength, 0.6, 1.6);
    } else if (mode < 3.5) {
      // SNAP: sharp bright crimson arena rim + luminous floor pulse.
      float snapDecay = 1.0 - 0.25 * prog;
      float hot = max(0.45, strength) * (2.1 + 1.9 * snapDecay);
      float flashPulse = 0.5 + 0.5 * sin(time * 30.0);
      vec3 crimson = vec3(1.0, 0.118, 0.165);
      vec3 hotCrimson = vec3(1.0, 0.48, 0.40);
      float fill = (1.0 - smoothstep(0.05, rim, r)) * (0.45 + 0.55 * n1);
      float core = exp(-r * 2.0);
      color = crimson * hot * (fill * 0.60 + core * 0.24);
      color += crimson * hot * 0.32 * (1.0 - smoothstep(0.0, rim, r));
      color += mix(crimson, hotCrimson, 0.6) * outerContour * (3.0 + 2.4 * snapDecay);
      color += crimson * rimNotches * outerContour * 2.0;
      color += hotCrimson * sideContour * (2.0 + 1.5 * snapDecay);
      color += vec3(1.0, 0.80, 0.70) * exp(-abs(r - rim + 0.025) * 85.0) * 2.0 * snapDecay;
      float a =
        fill * 0.68 +
        outerContour * 0.96 +
        sideContour * 0.85 +
        core * 0.25;
      alpha = baseMask * clamp(a, 0.0, 1.0) * (0.88 + 0.12 * flashPulse);
    } else {
      // STRIKE: blazing fiery-crimson shockwave expanding center -> arena rim.
      float fade = 1.0 - prog;
      float shockR = mix(0.04, 1.02, prog);
      float shock = exp(-abs(r - shockR) * 12.0);
      float shockCore = exp(-abs(r - shockR) * 26.0);
      float residual = (1.0 - smoothstep(0.06, rim, r)) * fade * fade;
      vec3 crimson = vec3(1.0, 0.118, 0.165);
      vec3 fire = vec3(1.0, 0.56, 0.20);
      float mixK = clamp(shockCore * 0.60 + n1 * 0.25, 0.0, 1.0);
      color = mix(crimson, fire, mixK);
      color *= 0.80 + 2.5 * shock + shockCore * 0.8 + residual * 1.35;
      color += fire * outerContour * shock * 2.4;
      float a =
        shock * 0.92 +
        shockCore * 0.40 +
        residual * 0.52 +
        outerContour * shock * 0.55;
      alpha =
        baseMask *
        clamp(a, 0.0, 1.0) *
        smoothstep(0.0, 0.10, fade);
      if (fade <= 0.001) alpha = 0.0;
    }

    if (!(alpha > 0.002)) discard;
    color = clamp(max(color, vec3(0.0)), vec3(0.0), vec3(6.0));
    gl_FragColor = vec4(color, clamp(alpha, 0.0, 1.0));
  }
`;

export class FloorTelegraph {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;

  private readonly uniforms: {
    uTime: { value: number };
    uArcRad: { value: number };
    uMode: { value: number };
    uIntensity: { value: number };
    uPulse: { value: number };
  };

  private visibleRequested = false;
  private currentMode: TelegraphMode = 'NONE';

  constructor() {
    this.uniforms = {
      uTime: { value: 0 },
      uArcRad: { value: (BOSS_CONSTANTS.BELT_SLAM.P1_ARC_DEG * Math.PI) / 180 },
      uMode: { value: MODE_VALUES.NONE },
      uIntensity: { value: 0 },
      uPulse: { value: 0 },
    };

    const geometry = new THREE.PlaneGeometry(BASE_RADIUS * 2, BASE_RADIUS * 2, 1, 1);
    // Lay the plane flat with local +Y mapped to world +Z (boss forward).
    geometry.rotateX(Math.PI / 2);

    const material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      toneMapped: false,
      fog: false,
    });

    this.mesh = new THREE.Mesh(geometry, material);
    this.mesh.name = 'BossBeltTelegraph';
    this.mesh.position.set(0, FLOOR_Y, 0);
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = 2;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
  }

  setVisible(visible: boolean): void {
    this.visibleRequested = visible === true;
    this.mesh.visible = this.visibleRequested && this.currentMode !== 'NONE';
  }

  setTransform(center: Vec3, yaw: number, radius?: number): void {
    const cx = Number.isFinite(center.x) ? center.x : 0;
    const cz = Number.isFinite(center.z) ? center.z : 0;
    this.mesh.position.set(cx, FLOOR_Y, cz);
    this.mesh.rotation.y = Number.isFinite(yaw) ? yaw : 0;
    const r =
      radius !== undefined && Number.isFinite(radius) && radius > 0 ? radius : BASE_RADIUS;
    const scaleXZ = clamp(r / BASE_RADIUS, 0.05, 8);
    this.mesh.scale.set(scaleXZ, 1, scaleXZ);
  }

  setState(
    arcDeg: number,
    mode: TelegraphMode,
    intensity: number,
    pulseProgress: number,
    elapsedSec: number,
  ): void {
    const safeMode: TelegraphMode =
      mode === 'WINDUP' ||
      mode === 'HOLD' ||
      mode === 'SNAP' ||
      mode === 'STRIKE' ||
      mode === 'NONE'
        ? mode
        : 'NONE';
    this.currentMode = safeMode;

    const deg = Number.isFinite(arcDeg) ? clamp(arcDeg, 1, 360) : BOSS_CONSTANTS.BELT_SLAM.P1_ARC_DEG;
    this.uniforms.uArcRad.value = (deg * Math.PI) / 180;
    this.uniforms.uMode.value = MODE_VALUES[safeMode];
    this.uniforms.uIntensity.value = Number.isFinite(intensity) ? clamp(intensity, 0, 4) : 0;
    this.uniforms.uPulse.value = Number.isFinite(pulseProgress) ? clamp(pulseProgress, 0, 1) : 0;
    const t = Number.isFinite(elapsedSec) ? Math.max(0, elapsedSec) : 0;
    this.uniforms.uTime.value = t % 1000;

    this.mesh.visible = this.visibleRequested && safeMode !== 'NONE';
  }

  dispose(): void {
    if (this.mesh.parent) this.mesh.parent.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
