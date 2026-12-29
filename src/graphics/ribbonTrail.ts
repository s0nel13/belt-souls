import * as THREE from 'three';
import { clampDelta } from '../core/constants';

/**
 * 12-sample ribbon trail (24 vertices, 22 triangles) with pre-allocated
 * buffers updated in place — zero per-frame allocations. Samples are stored in
 * world space, so the mesh should live under the scene root.
 */

const MAX_SAMPLES = 12;
const VERTEX_COUNT = MAX_SAMPLES * 2; // 24
const TRIANGLE_COUNT = (MAX_SAMPLES - 1) * 2; // 22
const INDEX_COUNT = TRIANGLE_COUNT * 3; // 66
const MAX_AGE_SEC = 0.22;

const VERTEX_SHADER = /* glsl */ `
  attribute vec3 aColor;
  attribute float aAlpha;
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    vColor = aColor;
    vAlpha = aAlpha;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    float alpha = clamp(vAlpha, 0.0, 1.0);
    if (alpha <= 0.002) discard;
    gl_FragColor = vec4(vColor * (0.55 + 0.75 * alpha), alpha);
  }
`;

export class RibbonTrail {
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.ShaderMaterial;

  private readonly positions = new Float32Array(VERTEX_COUNT * 3);
  private readonly colors = new Float32Array(VERTEX_COUNT * 3);
  private readonly alphas = new Float32Array(VERTEX_COUNT);

  private readonly baseX = new Float32Array(MAX_SAMPLES);
  private readonly baseY = new Float32Array(MAX_SAMPLES);
  private readonly baseZ = new Float32Array(MAX_SAMPLES);
  private readonly tipX = new Float32Array(MAX_SAMPLES);
  private readonly tipY = new Float32Array(MAX_SAMPLES);
  private readonly tipZ = new Float32Array(MAX_SAMPLES);
  private readonly ages = new Float32Array(MAX_SAMPLES);

  private readonly colorScratch = new THREE.Color();
  private baseR = 0.81;
  private baseG = 0.89;
  private baseB = 1.0;

  private sampleCount = 0;
  private active = true;
  private dirty = true;

  constructor(colorHex = 0xcfe4ff) {
    this.geometry = new THREE.BufferGeometry();

    const positionAttr = new THREE.BufferAttribute(this.positions, 3);
    positionAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', positionAttr);

    const colorAttr = new THREE.BufferAttribute(this.colors, 3);
    colorAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('aColor', colorAttr);

    const alphaAttr = new THREE.BufferAttribute(this.alphas, 1);
    alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('aAlpha', alphaAttr);

    const indices = new Uint16Array(INDEX_COUNT);
    let cursor = 0;
    for (let i = 0; i < MAX_SAMPLES - 1; i++) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices[cursor++] = a;
      indices[cursor++] = b;
      indices[cursor++] = c;
      indices[cursor++] = b;
      indices[cursor++] = d;
      indices[cursor++] = c;
    }
    this.geometry.setIndex(new THREE.BufferAttribute(indices, 1));

    this.material = new THREE.ShaderMaterial({
      uniforms: {},
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'RibbonTrail';
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = 4;
    this.mesh.visible = false;

    this.setColor(colorHex);
    this.geometry.setDrawRange(0, 0);
  }

  setColor(hex: number): void {
    const safe = Number.isFinite(hex) ? Math.floor(hex) & 0xffffff : 0xffffff;
    this.colorScratch.setHex(safe);
    this.baseR = this.colorScratch.r;
    this.baseG = this.colorScratch.g;
    this.baseB = this.colorScratch.b;
    this.dirty = true;
  }

  setActive(active: boolean): void {
    this.active = active === true;
  }

  pushSample(baseWorld: THREE.Vector3, tipWorld: THREE.Vector3): void {
    if (!this.active) return;
    const bx = baseWorld.x;
    const by = baseWorld.y;
    const bz = baseWorld.z;
    const tx = tipWorld.x;
    const ty = tipWorld.y;
    const tz = tipWorld.z;
    if (
      !Number.isFinite(bx) ||
      !Number.isFinite(by) ||
      !Number.isFinite(bz) ||
      !Number.isFinite(tx) ||
      !Number.isFinite(ty) ||
      !Number.isFinite(tz)
    ) {
      return;
    }

    const limit = Math.min(this.sampleCount, MAX_SAMPLES - 1);
    for (let i = limit; i >= 1; i--) {
      this.baseX[i] = this.baseX[i - 1] ?? 0;
      this.baseY[i] = this.baseY[i - 1] ?? 0;
      this.baseZ[i] = this.baseZ[i - 1] ?? 0;
      this.tipX[i] = this.tipX[i - 1] ?? 0;
      this.tipY[i] = this.tipY[i - 1] ?? 0;
      this.tipZ[i] = this.tipZ[i - 1] ?? 0;
      this.ages[i] = this.ages[i - 1] ?? 0;
    }

    this.baseX[0] = bx;
    this.baseY[0] = by;
    this.baseZ[0] = bz;
    this.tipX[0] = tx;
    this.tipY[0] = ty;
    this.tipZ[0] = tz;
    this.ages[0] = 0;
    if (this.sampleCount < MAX_SAMPLES) this.sampleCount++;
    this.dirty = true;
  }

  update(dt: number): void {
    const step = clampDelta(dt);
    if (step > 0) {
      for (let i = 0; i < this.sampleCount; i++) {
        this.ages[i] = (this.ages[i] ?? 0) + step;
      }
      while (this.sampleCount > 0 && (this.ages[this.sampleCount - 1] ?? 0) > MAX_AGE_SEC) {
        this.sampleCount--;
      }
    }

    if (this.sampleCount === 0) {
      if (this.dirty || this.mesh.visible) {
        this.writeEmptyState();
        this.dirty = false;
      }
      return;
    }

    const positions = this.positions;
    const colors = this.colors;
    const alphas = this.alphas;

    for (let i = 0; i < MAX_SAMPLES; i++) {
      const v = i * 2;
      const p = v * 3;
      const q = (v + 1) * 3;
      if (i < this.sampleCount) {
        positions[p] = this.baseX[i] ?? 0;
        positions[p + 1] = this.baseY[i] ?? 0;
        positions[p + 2] = this.baseZ[i] ?? 0;
        positions[q] = this.tipX[i] ?? 0;
        positions[q + 1] = this.tipY[i] ?? 0;
        positions[q + 2] = this.tipZ[i] ?? 0;

        const age = this.ages[i] ?? 0;
        const lifeRatio = Math.max(0, 1 - age / MAX_AGE_SEC);
        const alpha = lifeRatio * lifeRatio;
        const intensity = 0.6 + 0.65 * lifeRatio;
        const r = this.baseR * intensity;
        const g = this.baseG * intensity;
        const b = this.baseB * intensity;

        colors[p] = r;
        colors[p + 1] = g;
        colors[p + 2] = b;
        colors[q] = r * 1.15;
        colors[q + 1] = g * 1.15;
        colors[q + 2] = b * 1.15;
        alphas[v] = alpha * 0.82;
        alphas[v + 1] = alpha;
      } else {
        positions[p] = 0;
        positions[p + 1] = 0;
        positions[p + 2] = 0;
        positions[q] = 0;
        positions[q + 1] = 0;
        positions[q + 2] = 0;
        colors[p] = 0;
        colors[p + 1] = 0;
        colors[p + 2] = 0;
        colors[q] = 0;
        colors[q + 1] = 0;
        colors[q + 2] = 0;
        alphas[v] = 0;
        alphas[v + 1] = 0;
      }
    }

    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.aColor.needsUpdate = true;
    this.geometry.attributes.aAlpha.needsUpdate = true;

    if (this.sampleCount >= 2) {
      this.geometry.setDrawRange(0, (this.sampleCount - 1) * 6);
      this.mesh.visible = true;
    } else {
      this.geometry.setDrawRange(0, 0);
      this.mesh.visible = false;
    }
    this.dirty = false;
  }

  clear(): void {
    this.sampleCount = 0;
    this.writeEmptyState();
    this.dirty = false;
  }

  dispose(): void {
    if (this.mesh.parent) {
      this.mesh.parent.remove(this.mesh);
    }
    this.geometry.dispose();
    this.material.dispose();
  }

  private writeEmptyState(): void {
    this.positions.fill(0);
    this.colors.fill(0);
    this.alphas.fill(0);
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.aColor.needsUpdate = true;
    this.geometry.attributes.aAlpha.needsUpdate = true;
    this.geometry.setDrawRange(0, 0);
    this.mesh.visible = false;
  }
}
