import * as THREE from 'three';

/**
 * Souls-style translucent animated fog wall.
 * Custom NaN-safe GLSL: swirling layered procedural mist, pale-gold/ashen
 * edge glow, and a sealed state that intensifies opacity and shimmer.
 */

const VERTEX_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uSealed;
  varying vec2 vUv;

  void main() {
    vUv = uv;
    float t = clamp(uTime, 0.0, 1000.0);
    float sealed = clamp(uSealed, 0.0, 1.0);
    vec3 p = position;
    float ripple =
      sin(uv.y * 7.0 + t * 1.7) * 0.05 +
      sin(uv.x * 5.0 - t * 1.1) * 0.03;
    p.z += ripple * (0.65 + 0.55 * sealed);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uSealed;
  varying vec2 vUv;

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
    float t = clamp(uTime, 0.0, 1000.0);
    float sealed = clamp(uSealed, 0.0, 1.0);
    vec2 uv = clamp(vUv, 0.0, 1.0);

    // Layered drifting mist with domain-warped swirls.
    vec2 p = uv * vec2(2.8, 3.4);
    float flow = fbm(p + vec2(t * 0.07, -t * 0.11));
    vec2 warp = vec2(
      fbm(p * 1.7 + vec2(-t * 0.09, t * 0.05)),
      fbm(p * 1.7 + vec2(t * 0.06 + 4.1, t * 0.08 - 2.3))
    ) - 0.5;
    float mist = fbm(p * 1.45 + warp * 1.8 + vec2(t * 0.05, t * 0.09));
    float wisps = fbm(p * 2.6 - warp * 1.4 + vec2(-t * 0.13, t * 0.04));
    float density = clamp(mist * 0.62 + flow * 0.26 + wisps * 0.12, 0.0, 1.0);

    float shimmer = 0.5 + 0.5 * sin(
      uv.y * 26.0 - t * (2.4 + sealed * 2.2) + density * 9.0 + uv.x * 5.0
    );

    // Soft rectangular gate silhouette with an ethereal border aura.
    float edgeMask =
      smoothstep(0.0, 0.15, uv.x) *
      (1.0 - smoothstep(0.85, 1.0, uv.x)) *
      smoothstep(0.0, 0.10, uv.y) *
      (1.0 - smoothstep(0.88, 1.0, uv.y));
    float border = min(
      min(uv.x, 1.0 - uv.x) * 1.35,
      min(uv.y, 1.0 - uv.y)
    );
    float edgeGlow = exp(-max(0.0, border) * 15.0);
    float sideAura = exp(-min(uv.x, 1.0 - uv.x) * 18.0);

    vec3 ashen = vec3(0.56, 0.60, 0.68);
    vec3 paleGold = vec3(1.0, 0.79, 0.44);
    vec3 sealedGold = vec3(1.0, 0.90, 0.62);

    float toneMix = clamp(density * 0.9 + flow * 0.25, 0.0, 1.0);
    vec3 color = mix(ashen, paleGold, toneMix);
    color = mix(color, sealedGold, sealed * 0.45);

    float glow = edgeGlow * (0.55 + 0.35 * shimmer + 0.35 * sealed);
    color += paleGold * glow * 1.1;
    color += paleGold * sideAura * (0.25 + 0.25 * sealed) * 0.6;

    float alpha = edgeMask * clamp(0.30 + density * 0.62 + glow * 0.28, 0.0, 1.0);
    alpha *= 0.85 + 0.15 * shimmer * (0.4 + 0.6 * sealed);
    alpha = clamp(alpha * (0.90 + sealed * 0.28), 0.0, 0.95);

    color *= 0.85 + glow * 0.9 + sealed * 0.3 + shimmer * 0.12 * sealed;
    color = max(color, vec3(0.0));
    color = clamp(color, vec3(0.0), vec3(4.0));

    if (!(alpha > 0.002)) discard;
    gl_FragColor = vec4(color, alpha);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export class FogGateVisual {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;

  private readonly uniforms: {
    uTime: { value: number };
    uSealed: { value: number };
  };

  constructor() {
    this.uniforms = {
      uTime: { value: 0 },
      uSealed: { value: 0 },
    };

    const geometry = new THREE.PlaneGeometry(6.6, 5.2, 16, 12);
    const material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
      toneMapped: true,
      fog: false,
    });

    this.mesh = new THREE.Mesh(geometry, material);
    this.mesh.name = 'FogGateVisual';
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = 3;
  }

  update(elapsedSec: number, sealed: boolean): void {
    const time = Number.isFinite(elapsedSec) ? Math.max(0, elapsedSec) : 0;
    this.uniforms.uTime.value = time % 1000;
    this.uniforms.uSealed.value = sealed === true ? 1 : 0;
  }

  dispose(): void {
    if (this.mesh.parent) {
      this.mesh.parent.remove(this.mesh);
    }
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
