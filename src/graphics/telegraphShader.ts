import * as THREE from 'three';
import { BOSS_CONSTANTS, clamp } from '../core/constants';
import type { Vec3 } from '../core/types';

/**
 * Floor telegraph for the boss belt AoE slam.
 * A flat polygon-offset plane at y = 0.04 with a custom NaN-safe sector
 * shader clipped to ±uArcRad/2 around local +Z (boss forward).
 * Modes:
 *   NONE   — discarded / hidden
 *   WINDUP — dim ember arc fading in smoothly
 *   HOLD   — pulsing dark ember / amber fill with contracting tension ring
 *   SNAP   — blinding HDR crimson flash + crisp outer arc contour
 *   STRIKE — fast expanding shockwave that fades out
 */

export type TelegraphMode = 'NONE' | 'WINDUP' | 'HOLD' | 'SNAP' | 'STRIKE';

const FLOOR_Y = 0.04;
const BASE_RADIUS = BOSS_CONSTANTS.BELT_SLAM.RADIUS;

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

    // Jagged procedural rim with slow crawl.
    float n1 = fbm(vec2(ang * 2.6, r * 4.2) + vec2(time * 0.12, -time * 0.34));
    float n2 = valueNoise(vec2(ang * 9.0, r * 7.0) + vec2(-time * 0.5, time * 0.25));
    float rim = 0.93 + (n1 - 0.5) * 0.055 + (n2 - 0.5) * 0.02;
    rim = clamp(rim, 0.80, 0.985);

    float radialMask = 1.0 - smoothstep(rim - 0.022, rim + 0.006, r);
    float outerContour =
      smoothstep(rim - 0.036, rim - 0.012, r) *
      (1.0 - smoothstep(rim - 0.004, rim + 0.012, r));
    float sideContour =
      (1.0 - fullCircle) *
      (1.0 - smoothstep(0.0, 0.032, abs(absAng - (halfArc - 0.02)))) *
      smoothstep(0.05, 0.11, r) *
      radialMask;
    float baseMask = clamp(angMask * radialMask, 0.0, 1.0);

    vec3 color = vec3(0.0);
    float alpha = 0.0;

    if (mode < 1.5) {
      // WINDUP: dim ember/amber arc fading in smoothly.
      float fade = smoothstep(0.0, 1.0, prog);
      float fill = mix(0.55, 1.0, 1.0 - smoothstep(0.15, rim, r));
      float shimmer = 0.85 + 0.15 * sin(time * 3.2 + r * 10.0 + n1 * 4.0);
      vec3 cDark = vec3(0.55, 0.15, 0.04);
      vec3 cAmber = vec3(1.0, 0.48, 0.12);
      color = mix(cDark, cAmber, clamp(n1 * 0.8 + 0.15, 0.0, 1.0));
      color *= 0.60 + 0.35 * shimmer;
      color += cAmber * outerContour * 0.9;
      float a = fill * 0.30 + outerContour * 0.55 + sideContour * 0.35;
      alpha = baseMask * clamp(a, 0.0, 1.0) * fade * shimmer * (0.75 + 0.25 * strength);
    } else if (mode < 2.5) {
      // HOLD: pulsing dark ember / amber with contracting tension ring.
      float pulseWave = 0.5 + 0.5 * sin(time * (4.6 + 2.2 * strength) - prog * 5.0);
      float ringR = mix(0.92, 0.24, prog);
      float ring = exp(-abs(r - ringR) * 26.0);
      float innerRing = exp(-abs(r - ringR * 0.76) * 34.0) * 0.5;
      float ticks = smoothstep(
        0.65,
        0.95,
        valueNoise(vec2(ang * 16.0, 2.0) + vec2(0.0, time * 0.4))
      );
      vec3 cDeep = vec3(0.50, 0.12, 0.03);
      vec3 cAmber = vec3(1.0, 0.45, 0.10);
      float heat = clamp(
        ring * 0.9 + innerRing + n1 * 0.35 + prog * 0.22 + ticks * 0.15,
        0.0,
        1.0
      );
      color = mix(cDeep, cAmber, heat);
      color *= 0.75 + 0.55 * pulseWave;
      color += cAmber * outerContour * (1.3 + 0.5 * pulseWave);
      color += cAmber * sideContour * 0.8;
      float fill = (1.0 - smoothstep(0.12, rim, r)) * (0.45 + 0.55 * n1);
      float a =
        fill * 0.34 +
        ring * 0.46 +
        innerRing * 0.30 +
        ticks * 0.16 +
        outerContour * 0.75 +
        sideContour * 0.50;
      alpha =
        baseMask *
        clamp(a, 0.0, 1.0) *
        (0.72 + 0.34 * pulseWave) *
        clamp(0.65 + 0.45 * strength, 0.6, 1.6);
    } else if (mode < 3.5) {
      // SNAP: sudden HDR crimson flash + crisp contour for bloom.
      float snapDecay = 1.0 - 0.30 * prog;
      float hot = max(0.4, strength) * (1.9 + 1.9 * snapDecay);
      vec3 crimson = vec3(1.0, 0.118, 0.165);
      vec3 hotCrimson = vec3(1.0, 0.46, 0.36);
      float fill = (1.0 - smoothstep(0.06, rim, r)) * (0.5 + 0.5 * n1);
      float core = exp(-r * 2.1);
      color = crimson * hot * (fill * 0.55 + core * 0.22);
      color += mix(crimson, hotCrimson, 0.55) * outerContour * (2.6 + 2.2 * snapDecay);
      color += hotCrimson * sideContour * (2.0 + 1.5 * snapDecay);
      color += vec3(1.0, 0.78, 0.66) * exp(-abs(r - rim + 0.02) * 70.0) * 1.6 * snapDecay;
      float a = fill * 0.66 + outerContour * 0.95 + sideContour * 0.85 + core * 0.25;
      alpha = baseMask * clamp(a, 0.0, 1.0);
    } else {
      // STRIKE: rapid expanding shockwave that fades out.
      float fade = 1.0 - prog;
      float shockR = mix(0.16, 1.04, prog);
      float shock = exp(-abs(r - shockR) * 15.0);
      float residual = (1.0 - smoothstep(0.08, rim, r)) * fade * fade;
      vec3 crimson = vec3(1.0, 0.16, 0.11);
      vec3 fire = vec3(1.0, 0.56, 0.20);
      color = mix(crimson, fire, clamp(shock * 0.55 + n1 * 0.25, 0.0, 1.0));
      color *= 0.75 + 2.3 * shock + residual * 1.2;
      color += fire * outerContour * shock * 2.2;
      float a = shock * 0.90 + residual * 0.50 + outerContour * shock * 0.50;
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
