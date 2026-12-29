import * as THREE from 'three';

/**
 * Procedural night sky dome with a pale moon over the boss arena (-Z) and a
 * Phase 2 crimson eclipse transition. All shading is NaN-safe (no unguarded
 * pow/normalize) because it feeds an HDR bloom chain.
 */

const MOON_ELEVATION_RAD = THREE.MathUtils.degToRad(22);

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
uniform vec3 uZenithP1;
uniform vec3 uHorizonP1;
uniform vec3 uZenithP2;
uniform vec3 uHorizonP2;
uniform vec3 uMoonDir;
uniform vec3 uMoonColor;

varying vec3 vDir;

void main() {
  vec3 dir = normalize(vDir + vec3(0.000001));
  float up = clamp(dir.y, -1.0, 1.0);
  float h = clamp(up * 0.5 + 0.5, 0.0, 1.0);
  float grad = pow(max(0.0001, h), 0.55);

  float eclipse = clamp(uEclipseFactor, 0.0, 1.0);
  vec3 zenith = mix(uZenithP1, uZenithP2, eclipse);
  vec3 horizon = mix(uHorizonP1, uHorizonP2, eclipse);
  vec3 color = mix(horizon, zenith, grad);

  // Darken below the horizon line into an ashen abyss.
  float below = smoothstep(-0.3, 0.02, dir.y);
  color *= mix(0.45, 1.0, below);

  // Crimson horizon bloom in Phase 2.
  float horizonBand = exp(-abs(up) * 6.5);
  vec3 crimson = vec3(0.62, 0.065, 0.05);
  color += crimson * horizonBand * eclipse * 0.8;

  // Moon direction (elevated over -Z / boss arena).
  float moonDot = clamp(dot(dir, normalize(uMoonDir + vec3(0.000001))), -1.0, 1.0);
  float ang = acos(moonDot);
  float ang2 = ang * ang;

  // Phase 1: pale moon disc with layered soft halo.
  float moonDisc = 1.0 - smoothstep(0.038, 0.044, ang);
  float moonLimb = 0.74 + 0.26 * (1.0 - smoothstep(0.012, 0.05, ang));
  float moonHalo = exp(-ang2 * 46.0) * 0.34 + exp(-ang2 * 7.0) * 0.08;
  vec3 moon = uMoonColor * (moonDisc * moonLimb * 1.35 + moonHalo);
  color += moon * (1.0 - eclipse);

  // Phase 2: dark eclipse disc with a burning, flickering corona ring.
  float eclipseCore = 1.0 - smoothstep(0.04, 0.047, ang);
  float coronaRing = (1.0 - smoothstep(0.046, 0.074, ang)) * smoothstep(0.035, 0.043, ang);
  float flicker = 0.82 + 0.18 * sin(uTime * 7.0 + ang * 34.0);
  vec3 corona = vec3(1.0, 0.32, 0.09);

  vec3 eclipsedBase = color * 0.5 + vec3(0.004, 0.003, 0.005);
  color = mix(color, eclipsedBase, eclipseCore * eclipse);
  color += corona * coronaRing * flicker * 2.6 * eclipse;
  color += vec3(0.72, 0.15, 0.05) * exp(-ang2 * 16.0) * 0.5 * eclipse * flicker;

  color = max(color, vec3(0.0));
  gl_FragColor = vec4(color, 1.0);

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class SkyDome {
  readonly mesh: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;

  private readonly uniforms: {
    uEclipseFactor: { value: number };
    uTime: { value: number };
    uZenithP1: { value: THREE.Color };
    uHorizonP1: { value: THREE.Color };
    uZenithP2: { value: THREE.Color };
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
      uZenithP1: { value: new THREE.Color(0x090c12) },
      uHorizonP1: { value: new THREE.Color(0x1a202c) },
      uZenithP2: { value: new THREE.Color(0x0d0709) },
      uHorizonP2: { value: new THREE.Color(0x3a1114) },
      uMoonDir: { value: moonDir },
      uMoonColor: { value: new THREE.Color(0xd9e4f4) },
    };

    const geometry = new THREE.SphereGeometry(60, 32, 20);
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

  update(cameraPos: THREE.Vector3, eclipseFactor: number, elapsedSec: number): void {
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
  }

  dispose(): void {
    if (this.mesh.parent) {
      this.mesh.parent.remove(this.mesh);
    }
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
