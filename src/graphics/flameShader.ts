import * as THREE from 'three';

/**
 * Volumetric-style animated dark-fantasy fire shader rendered on three crossed
 * vertical planes (0, 60, 120 deg) so flames read organically from every angle
 * with zero polyhedral cone facets. Strictly NaN-safe GLSL and HDR-balanced
 * for UnrealBloomPass (threshold 1.05).
 */

const FLAME_VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
varying float vPlaneId;

attribute float aPlaneId;

uniform float uTime;
uniform float uSpeed;
uniform float uPhase;

void main() {
  vUv = uv;
  vPlaneId = aPlaneId;

  vec3 pos = position;
  float h = clamp(uv.y, 0.0, 1.0);
  float t = uTime * uSpeed + uPhase + aPlaneId * 1.9;

  // Subtle organic sway increasing toward the upper flame tip.
  float sway = sin(t * 2.1 + h * 3.4) * 0.16 + sin(t * 4.3 + h * 6.2) * 0.06;
  float flutter = cos(t * 2.7 + h * 4.1) * 0.09;
  pos.x += sway * h * h;
  pos.z += flutter * h * h;

  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

const FLAME_FRAGMENT_SHADER = /* glsl */ `
varying vec2 vUv;
varying float vPlaneId;

uniform float uTime;
uniform float uSpeed;
uniform float uPhase;
uniform float uIntensity;
uniform vec3 uCoreColor;
uniform vec3 uMidColor;
uniform vec3 uTipColor;

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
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
  float value = 0.0;
  float amp = 0.5;
  value += amp * valueNoise(p);
  p *= 2.04;
  amp *= 0.5;
  value += amp * valueNoise(p);
  p *= 2.07;
  amp *= 0.5;
  value += amp * valueNoise(p);
  return value;
}

void main() {
  float t = uTime * uSpeed + uPhase + vPlaneId * 2.37;
  vec2 uv = vUv;
  float x = (uv.x - 0.5) * 2.0;
  float y = clamp(uv.y, 0.0, 1.0);

  // Upward-scrolling turbulent distortion for curling flame licks.
  vec2 nUv1 = vec2(x * 1.45, y * 2.3 - t * 1.65);
  vec2 nUv2 = vec2(x * 2.6 + 3.1, y * 4.2 - t * 2.85);
  float n1 = fbm(nUv1);
  float n2 = fbm(nUv2);
  float noise = n1 * 0.65 + n2 * 0.35;

  // Tapered teardrop width: full near base, pinching gracefully toward the tip.
  // Note: GLSL ES forbids pow(0, p) and smoothstep(hi, lo, x) — keep all edges ascending!
  float lateralWarp = (noise - 0.48) * mix(0.28, 0.92, y);
  float halfWidth = mix(0.86, 0.04, pow(max(y, 0.0001), 0.72));
  float dist = abs(x + lateralWarp) / max(halfWidth, 0.06);

  float body = 1.0 - smoothstep(0.14, 1.0, dist);
  float baseFade = smoothstep(0.0, 0.14, y);
  float topFade = 1.0 - smoothstep(0.22, 1.0, y + (noise - 0.5) * 0.45);
  float alpha = body * baseFade * topFade;

  // Carve hollow wisps in the upper half for believable fire tongues.
  float erosion = smoothstep(0.18, 0.68, noise + (1.0 - y) * 0.58);
  alpha *= mix(1.0, erosion, smoothstep(0.2, 0.85, y));

  float flicker = 0.86 + 0.14 * sin(t * 6.5 + noise * 4.0);
  alpha = clamp(alpha * flicker, 0.0, 1.0);
  if (alpha < 0.015) discard;

  // Heat gradient: hot ivory-gold core -> rich amber-orange -> deep ember crimson tips.
  float coreMask = (1.0 - smoothstep(0.0, 0.55, dist)) * (1.0 - smoothstep(0.05, 0.65, y));
  float heat = clamp(alpha * 0.85 + coreMask * 0.65 + (1.0 - y) * 0.22, 0.0, 1.35);

  vec3 col = mix(uTipColor, uMidColor, smoothstep(0.15, 0.62, heat));
  col = mix(col, uCoreColor, smoothstep(0.68, 1.15, heat));

  // Clamp final HDR energy so bloom stays warm and never blows out into white polygons.
  vec3 finalColor = clamp(col * alpha * uIntensity, vec3(0.0), vec3(2.4));
  gl_FragColor = vec4(finalColor, alpha);
}
`;

/**
 * Three crossed vertical quads intersecting at 0, 60, and 120 degrees.
 * Pivot sits at y = 0 (flame base); unit half-width = 1, unit height = 1.
 */
export function createCrossedFlameGeometry(): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const planeIds: number[] = [];
  const indices: number[] = [];

  for (let p = 0; p < 3; p++) {
    const angle = (p * Math.PI) / 3;
    const dx = Math.cos(angle);
    const dz = Math.sin(angle);
    const base = positions.length / 3;

    // Subdivided slightly vertically so vertex sway bends smoothly like real fire.
    const rows = 4;
    for (let r = 0; r <= rows; r++) {
      const v = r / rows;
      positions.push(-dx, v, -dz);
      uvs.push(0, v);
      planeIds.push(p);

      positions.push(dx, v, dz);
      uvs.push(1, v);
      planeIds.push(p);
    }

    for (let r = 0; r < rows; r++) {
      const i0 = base + r * 2;
      indices.push(i0, i0 + 1, i0 + 2, i0 + 1, i0 + 3, i0 + 2);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('aPlaneId', new THREE.Float32BufferAttribute(planeIds, 1));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

export interface FlameMaterialOptions {
  readonly phase?: number;
  readonly speed?: number;
  readonly intensity?: number;
  readonly coreColor?: number;
  readonly midColor?: number;
  readonly tipColor?: number;
}

export function createFlameShaderMaterial(
  options: FlameMaterialOptions = {},
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uSpeed: { value: options.speed ?? 1.0 },
      uPhase: { value: options.phase ?? 0 },
      uIntensity: { value: options.intensity ?? 1.65 },
      uCoreColor: { value: new THREE.Color(options.coreColor ?? 0xfff0c2) },
      uMidColor: { value: new THREE.Color(options.midColor ?? 0xff7b1c) },
      uTipColor: { value: new THREE.Color(options.tipColor ?? 0x9c1e0c) },
    },
    vertexShader: FLAME_VERTEX_SHADER,
    fragmentShader: FLAME_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: true,
    fog: false,
  });
}
