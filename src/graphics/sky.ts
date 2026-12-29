import * as THREE from 'three';
import { VISUAL_CONSTANTS } from '../core/constants';

/**
 * Procedural atmospheric sky dome: an overcast ashen-silver twilight with a
 * massive dark eclipse sun over the boss arena (-Z), transitioning into a
 * blood eclipse in Phase 2. The shader emits clean linear HDR values; when
 * rendered through EffectComposer + OutputPass those passes apply ACES tone
 * mapping and sRGB encoding once. In direct render mode the shader applies the
 * same output transform itself via `uApplyOutputEncode`.
 * All shading is NaN-safe (guarded normalize/pow/acos) because it feeds an HDR
 * bloom chain.
 */

const MOON_ELEVATION_RAD = THREE.MathUtils.degToRad(20);
const SUN_ANGULAR_RADIUS = 0.092;

const SKY_VERTEX_SHADER = /* glsl */ `
varying vec3 vDir;

void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const SKY_FRAGMENT_SHADER = /* glsl */ `
uniform float uEclipseFactor;
uniform float uTime;
uniform float uApplyOutputEncode;
uniform float uExposure;
uniform vec3 uZenithP1;
uniform vec3 uMidP1;
uniform vec3 uHorizonP1;
uniform vec3 uZenithP2;
uniform vec3 uMidP2;
uniform vec3 uHorizonP2;
uniform vec3 uMoonDir;
uniform vec3 uMoonColor;

varying vec3 vDir;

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

float fbmClouds(vec2 p) {
  float sum = 0.0;
  float amp = 0.5;
  mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    sum += amp * valueNoise(p);
    p = rot * p * 2.03 + vec2(17.1, 9.2);
    amp *= 0.5;
  }
  return sum;
}

vec3 acesFilmic(vec3 x) {
  vec3 v = max(x, vec3(0.0));
  return clamp((v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14), 0.0, 1.0);
}

vec3 linearToSrgb(vec3 c) {
  vec3 v = max(c, vec3(0.0));
  vec3 lo = v * 12.92;
  vec3 hi = 1.055 * pow(max(v, vec3(0.00001)), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), v));
}

void main() {
  vec3 dir = normalize(vDir + vec3(0.000001));
  float eclipse = clamp(uEclipseFactor, 0.0, 1.0);

  vec3 zenith = mix(uZenithP1, uZenithP2, eclipse);
  vec3 mid = mix(uMidP1, uMidP2, eclipse);
  vec3 horizon = mix(uHorizonP1, uHorizonP2, eclipse);

  float up = clamp(dir.y, -1.0, 1.0);
  float t = max(up, 0.0);
  vec3 color = mix(horizon, mid, smoothstep(0.0, 0.28, t));
  color = mix(color, zenith, smoothstep(0.22, 0.92, t));

  // Darken below the horizon line into an ashen abyss.
  float below = smoothstep(-0.28, 0.01, dir.y);
  color *= mix(0.38, 1.0, below);

  // Luminous misty horizon haze.
  float horizonHaze = exp(-abs(up) * 9.0);
  color += horizon * horizonHaze * (0.16 + 0.08 * eclipse);

  // Blood-ash horizon flare in Phase 2.
  float bloodBand = exp(-abs(up) * 5.5);
  color += vec3(0.45, 0.06, 0.035) * bloodBand * eclipse * 0.35;

  // Drifting procedural fBM cloud layers over the dark gothic sky.
  vec2 cloudCoord = dir.xz / (abs(dir.y) + 0.32);
  vec2 drift = vec2(uTime * 0.006, uTime * 0.0035);
  float c1 = fbmClouds(cloudCoord * 1.35 + drift);
  float c2 = fbmClouds(cloudCoord * 2.9 - drift * 1.7 + vec2(4.1, 1.7));
  float cloudDensity = smoothstep(0.42, 0.78, c1 * 0.65 + c2 * 0.35);
  float cloudFade = smoothstep(0.015, 0.22, dir.y) * (1.0 - smoothstep(0.75, 1.0, dir.y));
  cloudDensity *= cloudFade;
  float cloudLight = 0.35 + 0.65 * (1.0 - smoothstep(0.0, 0.45, dir.y));
  vec3 cloudDark = mix(vec3(0.015, 0.021, 0.032), vec3(0.018, 0.006, 0.008), eclipse);
  vec3 cloudLit = mix(vec3(0.075, 0.09, 0.115), vec3(0.13, 0.035, 0.03), eclipse);
  vec3 cloudColor = mix(cloudDark, cloudLit, cloudLight * (0.55 + 0.45 * (1.0 - cloudDensity)));
  color = mix(color, cloudColor, cloudDensity * mix(0.5, 0.62, eclipse));

  // Massive Dark Eclipse Sun elevated over -Z (boss arena).
  float moonDot = clamp(dot(dir, normalize(uMoonDir + vec3(0.000001))), -1.0, 1.0);
  float ang = acos(moonDot);

  // Pitch-black solid solar disc with a crisp, razor-sharp limb.
  float disc = 1.0 - smoothstep(${SUN_ANGULAR_RADIUS.toFixed(3)} - 0.0035, ${SUN_ANGULAR_RADIUS.toFixed(3)} + 0.0015, ang);
  vec3 coreColor = mix(vec3(0.008, 0.009, 0.014), vec3(0.03, 0.006, 0.006), eclipse);
  color = mix(color, coreColor, disc);

  // Razor-sharp corona ring outside the black disc; masked so the core stays
  // pitch black and never blows out into a white ball under bloom.
  float coronaMask = smoothstep(${SUN_ANGULAR_RADIUS.toFixed(3)} - 0.0015, ${SUN_ANGULAR_RADIUS.toFixed(3)} + 0.004, ang);
  float ringD = (ang - ${SUN_ANGULAR_RADIUS.toFixed(3)} * 1.014) / 0.0075;
  float ring = exp(-ringD * ringD) * coronaMask;
  float rimD = (ang - ${SUN_ANGULAR_RADIUS.toFixed(3)} * 1.045) / 0.02;
  float rim = exp(-rimD * rimD) * coronaMask;
  float outside = max(ang - ${SUN_ANGULAR_RADIUS.toFixed(3)}, 0.0);
  float halo = exp(-outside * 16.0) * coronaMask * 0.09 + exp(-outside * 4.5) * coronaMask * 0.025;
  float flicker = 0.86 + 0.14 * sin(uTime * 5.2 + ang * 42.0);
  vec3 ivoryAmber = mix(normalize(uMoonColor + vec3(0.000001)), vec3(1.0, 0.78, 0.5), 0.25);
  vec3 coronaColor = mix(ivoryAmber, vec3(1.0, 0.24, 0.08), eclipse);
  float pulse = mix(1.0, flicker, eclipse);
  // Restrained peak (~1.15) so bloom adds a delicate eerie rim glow only.
  color += coronaColor * (ring * 1.02 + rim * 0.18 + halo) * pulse;

  // Phase 2 flaring molten outer corona.
  float flareD = (ang - ${SUN_ANGULAR_RADIUS.toFixed(3)} * 1.24) / 0.028;
  float flare = exp(-flareD * flareD) * coronaMask;
  color += vec3(1.0, 0.22, 0.06) * flare * flicker * eclipse * 0.55;

  color = max(color, vec3(0.0));

  if (uApplyOutputEncode > 0.5) {
    color = acesFilmic(color * uExposure);
    color = linearToSrgb(color);
  }

  gl_FragColor = vec4(color, 1.0);
}
`;

export class SkyDome {
  readonly mesh: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;

  private readonly uniforms: {
    uEclipseFactor: { value: number };
    uTime: { value: number };
    uApplyOutputEncode: { value: number };
    uExposure: { value: number };
    uZenithP1: { value: THREE.Color };
    uMidP1: { value: THREE.Color };
    uHorizonP1: { value: THREE.Color };
    uZenithP2: { value: THREE.Color };
    uMidP2: { value: THREE.Color };
    uHorizonP2: { value: THREE.Color };
    uMoonDir: { value: THREE.Vector3 };
    uMoonColor: { value: THREE.Color };
  };

  constructor() {
    const moonDir = new THREE.Vector3(
      0,
      Math.sin(MOON_ELEVATION_RAD),
      -Math.cos(MOON_ELEVATION_RAD),
    ).normalize();

    this.uniforms = {
      uEclipseFactor: { value: 0 },
      uTime: { value: 0 },
      uApplyOutputEncode: { value: 0 },
      uExposure: { value: VISUAL_CONSTANTS.TONE_MAPPING_EXPOSURE },
      uZenithP1: { value: new THREE.Color(0x0a0e16) },
      uMidP1: { value: new THREE.Color(0x1b222e) },
      uHorizonP1: { value: new THREE.Color(0x323b4a) },
      uZenithP2: { value: new THREE.Color(0x0d0609) },
      uMidP2: { value: new THREE.Color(0x2a0e11) },
      uHorizonP2: { value: new THREE.Color(0x4a1412) },
      uMoonDir: { value: moonDir },
      uMoonColor: { value: new THREE.Color(0xfff1d6) },
    };

    const geometry = new THREE.SphereGeometry(60, 48, 28);
    const material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: SKY_VERTEX_SHADER,
      fragmentShader: SKY_FRAGMENT_SHADER,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
    });

    this.mesh = new THREE.Mesh(geometry, material);
    this.mesh.name = 'SkyDome';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -1000;
    this.mesh.matrixAutoUpdate = true;
  }

  update(
    cameraPos: THREE.Vector3,
    eclipseFactor: number,
    elapsedSec: number,
    directMode = false,
  ): void {
    const px = Number.isFinite(cameraPos.x) ? cameraPos.x : 0;
    const py = Number.isFinite(cameraPos.y) ? cameraPos.y : 0;
    const pz = Number.isFinite(cameraPos.z) ? cameraPos.z : 0;
    this.mesh.position.set(px, py, pz);

    const raw = Number.isFinite(eclipseFactor) ? eclipseFactor : 0;
    const k = raw < 0 ? 0 : raw > 1 ? 1 : raw;
    const smooth = k * k * (3 - 2 * k);
    this.uniforms.uEclipseFactor.value = smooth;

    const time = Number.isFinite(elapsedSec) ? elapsedSec : 0;
    this.uniforms.uTime.value = time % 1000;
    this.uniforms.uApplyOutputEncode.value = directMode === true ? 1 : 0;
  }

  dispose(): void {
    if (this.mesh.parent) {
      this.mesh.parent.remove(this.mesh);
    }
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
