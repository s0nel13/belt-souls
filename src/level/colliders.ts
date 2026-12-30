import { LEVEL_CONSTANTS, clamp } from '../core/constants';
import type {
  AABBCollider,
  ArenaCircleCollider,
  CylinderCollider,
  Vec2,
  Vec3,
  WorldColliders,
} from '../core/types';

/**
 * Pure analytical 2D (XZ) collision layout for «Дорога до босса».
 * Zero Three.js / DOM imports so Vitest runs in Node.
 *
 * Playable footprint (smooth floor at y = 0):
 *   Start plaza  : x [-7, 7],      z [-10, 8]
 *   Zone 1       : x [-5, 5],      z [-30, -10]
 *   Courtyard    : x [-9, 9],      z [-58, -30]
 *   Bridge       : x [-4.25, 4.25], z [-88, -58]
 *   Vestibule    : x [-3.1, 3.1],  z [-90.5, -88]
 *   Boss Arena   : circle center (0, -108), radius 18
 */

const DOORWAY_HALF_WIDTH = 3.1;
const DOORWAY_MIN_Z = -91.5;
const DOORWAY_MAX_Z = -87;
const FOG_GATE_Z = LEVEL_CONSTANTS.FOG_GATE_Z;
const ARENA_INSIDE_Z = FOG_GATE_Z - 1.5;

const CAMERA_WALL_PADDING = 0.4;
const CAMERA_ARENA_PADDING = 0.6;
const CAMERA_FOG_MARGIN = 0.45;
const MAX_SUBSTEP_DIST = 0.2;
const MAX_SUBSTEPS = 2048;

const ROAD_AABBS: readonly AABBCollider[] = Object.freeze([
  // Start plaza back wall and side walls.
  Object.freeze({ minX: -8, maxX: 8, minZ: 8, maxZ: 9, maxY: 4.2 }),
  Object.freeze({ minX: -8, maxX: -7, minZ: -10, maxZ: 8, maxY: 3.0 }),
  Object.freeze({ minX: 7, maxX: 8, minZ: -10, maxZ: 8, maxY: 3.0 }),

  // Plaza -> Zone 1 narrowing shoulders.
  Object.freeze({ minX: -8, maxX: -5, minZ: -11, maxZ: -10, maxY: 3.0 }),
  Object.freeze({ minX: 5, maxX: 8, minZ: -11, maxZ: -10, maxY: 3.0 }),

  // Zone 1 corridor side walls.
  Object.freeze({ minX: -6, maxX: -5, minZ: -30, maxZ: -10, maxY: 3.0 }),
  Object.freeze({ minX: 5, maxX: 6, minZ: -30, maxZ: -10, maxY: 3.0 }),

  // Zone 1 -> Courtyard widening shoulders.
  Object.freeze({ minX: -9, maxX: -5, minZ: -30, maxZ: -29, maxY: 3.2 }),
  Object.freeze({ minX: 5, maxX: 9, minZ: -30, maxZ: -29, maxY: 3.2 }),

  // Courtyard side walls.
  Object.freeze({ minX: -10, maxX: -9, minZ: -58, maxZ: -30, maxY: 3.2 }),
  Object.freeze({ minX: 9, maxX: 10, minZ: -58, maxZ: -30, maxY: 3.2 }),

  // Courtyard -> Bridge narrowing shoulders.
  Object.freeze({ minX: -9, maxX: -4.25, minZ: -59, maxZ: -58, maxY: 2.6 }),
  Object.freeze({ minX: 4.25, maxX: 9, minZ: -59, maxZ: -58, maxY: 2.6 }),

  // Bridge low parapet walls.
  Object.freeze({ minX: -5.25, maxX: -4.25, minZ: -88, maxZ: -58, maxY: 1.15 }),
  Object.freeze({ minX: 4.25, maxX: 5.25, minZ: -88, maxZ: -58, maxY: 1.15 }),

  // Fog gate portal shoulders (south side of bridge end).
  Object.freeze({ minX: -4.25, maxX: -3.1, minZ: -89, maxZ: -88, maxY: 2.8 }),
  Object.freeze({ minX: 3.1, maxX: 4.25, minZ: -89, maxZ: -88, maxY: 2.8 }),

  // Vestibule side walls leading to the arena.
  Object.freeze({ minX: -4.1, maxX: -3.1, minZ: -90.5, maxZ: -88, maxY: 2.8 }),
  Object.freeze({ minX: 3.1, maxX: 4.1, minZ: -90.5, maxZ: -88, maxY: 2.8 }),

  // Courtyard gothic arch piers (z = -31.6, -56.4; sx = 1.85, sz = 1.5).
  Object.freeze({ minX: -9.06, maxX: -7.77, minZ: -32.02, maxZ: -31.18, maxY: 4.2 }),
  Object.freeze({ minX: 7.77, maxX: 9.06, minZ: -32.02, maxZ: -31.18, maxY: 4.2 }),
  Object.freeze({ minX: -9.06, maxX: -7.77, minZ: -56.82, maxZ: -55.98, maxY: 4.2 }),
  Object.freeze({ minX: 7.77, maxX: 9.06, minZ: -56.82, maxZ: -55.98, maxY: 4.2 }),

  // Bridge gothic arch piers (z = -64.5, -73.5, -82.5; sx = 0.96, sz = 1.2).
  Object.freeze({ minX: -4.7, maxX: -4.03, minZ: -64.83, maxZ: -64.17, maxY: 3.4 }),
  Object.freeze({ minX: 4.03, maxX: 4.7, minZ: -64.83, maxZ: -64.17, maxY: 3.4 }),
  Object.freeze({ minX: -4.7, maxX: -4.03, minZ: -73.83, maxZ: -73.17, maxY: 3.4 }),
  Object.freeze({ minX: 4.03, maxX: 4.7, minZ: -73.83, maxZ: -73.17, maxY: 3.4 }),
  Object.freeze({ minX: -4.7, maxX: -4.03, minZ: -82.83, maxZ: -82.17, maxY: 3.4 }),
  Object.freeze({ minX: 4.03, maxX: 4.7, minZ: -82.83, maxZ: -82.17, maxY: 3.4 }),

  // Interior engaged brick buttresses along plaza (x = ±7), Zone 1 (x = ±5), courtyard (x = ±9), back wall (z = 8).
  Object.freeze({ minX: 6.79, maxX: 7.0, minZ: -7.9, maxZ: -7.1, maxY: 3.0 }),
  Object.freeze({ minX: 6.79, maxX: 7.0, minZ: -3.4, maxZ: -2.6, maxY: 3.0 }),
  Object.freeze({ minX: 6.79, maxX: 7.0, minZ: 1.1, maxZ: 1.9, maxY: 3.0 }),
  Object.freeze({ minX: 6.79, maxX: 7.0, minZ: 5.6, maxZ: 6.4, maxY: 3.0 }),
  Object.freeze({ minX: -7.0, maxX: -6.79, minZ: -7.9, maxZ: -7.1, maxY: 3.0 }),
  Object.freeze({ minX: -7.0, maxX: -6.79, minZ: -3.4, maxZ: -2.6, maxY: 3.0 }),
  Object.freeze({ minX: -7.0, maxX: -6.79, minZ: 1.1, maxZ: 1.9, maxY: 3.0 }),
  Object.freeze({ minX: -7.0, maxX: -6.79, minZ: 5.6, maxZ: 6.4, maxY: 3.0 }),
  Object.freeze({ minX: 4.79, maxX: 5.0, minZ: -12.9, maxZ: -12.1, maxY: 3.0 }),
  Object.freeze({ minX: 4.79, maxX: 5.0, minZ: -17.4, maxZ: -16.6, maxY: 3.0 }),
  Object.freeze({ minX: 4.79, maxX: 5.0, minZ: -21.9, maxZ: -21.1, maxY: 3.0 }),
  Object.freeze({ minX: 4.79, maxX: 5.0, minZ: -26.4, maxZ: -25.6, maxY: 3.0 }),
  Object.freeze({ minX: 4.79, maxX: 5.0, minZ: -29.2, maxZ: -28.4, maxY: 3.0 }),
  Object.freeze({ minX: -5.0, maxX: -4.79, minZ: -12.9, maxZ: -12.1, maxY: 3.0 }),
  Object.freeze({ minX: -5.0, maxX: -4.79, minZ: -17.4, maxZ: -16.6, maxY: 3.0 }),
  Object.freeze({ minX: -5.0, maxX: -4.79, minZ: -21.9, maxZ: -21.1, maxY: 3.0 }),
  Object.freeze({ minX: -5.0, maxX: -4.79, minZ: -26.4, maxZ: -25.6, maxY: 3.0 }),
  Object.freeze({ minX: -5.0, maxX: -4.79, minZ: -29.2, maxZ: -28.4, maxY: 3.0 }),
  Object.freeze({ minX: 8.79, maxX: 9.0, minZ: -32.4, maxZ: -31.6, maxY: 3.2 }),
  Object.freeze({ minX: 8.79, maxX: 9.0, minZ: -38.9, maxZ: -38.1, maxY: 3.2 }),
  Object.freeze({ minX: 8.79, maxX: 9.0, minZ: -45.4, maxZ: -44.6, maxY: 3.2 }),
  Object.freeze({ minX: 8.79, maxX: 9.0, minZ: -51.9, maxZ: -51.1, maxY: 3.2 }),
  Object.freeze({ minX: 8.79, maxX: 9.0, minZ: -56.9, maxZ: -56.1, maxY: 3.2 }),
  Object.freeze({ minX: -9.0, maxX: -8.79, minZ: -32.4, maxZ: -31.6, maxY: 3.2 }),
  Object.freeze({ minX: -9.0, maxX: -8.79, minZ: -38.9, maxZ: -38.1, maxY: 3.2 }),
  Object.freeze({ minX: -9.0, maxX: -8.79, minZ: -45.4, maxZ: -44.6, maxY: 3.2 }),
  Object.freeze({ minX: -9.0, maxX: -8.79, minZ: -51.9, maxZ: -51.1, maxY: 3.2 }),
  Object.freeze({ minX: -9.0, maxX: -8.79, minZ: -56.9, maxZ: -56.1, maxY: 3.2 }),
  Object.freeze({ minX: -6.4, maxX: -5.6, minZ: 7.79, maxZ: 8.0, maxY: 4.2 }),
  Object.freeze({ minX: -2.4, maxX: -1.6, minZ: 7.79, maxZ: 8.0, maxY: 4.2 }),
  Object.freeze({ minX: 1.6, maxX: 2.4, minZ: 7.79, maxZ: 8.0, maxY: 4.2 }),
  Object.freeze({ minX: 5.6, maxX: 6.4, minZ: 7.79, maxZ: 8.0, maxY: 4.2 }),
]);

const COURTYARD_PILLARS: readonly CylinderCollider[] = Object.freeze([
  Object.freeze({ x: -6, z: -35.5, radius: 0.62, height: 4.6 }),
  Object.freeze({ x: 6, z: -35.5, radius: 0.62, height: 4.6 }),
  Object.freeze({ x: -6, z: -52.5, radius: 0.62, height: 4.6 }),
  Object.freeze({ x: 6, z: -52.5, radius: 0.62, height: 4.6 }),
]);

// Solid non-pillar environmental props (kept separate from `colliders.cylinders`
// so RoadToBossLevel never spawns extra stone pillars at these positions).
const STATIC_PROP_CYLINDERS: readonly CylinderCollider[] = Object.freeze([
  // Bonfire mound & weapon rack (both stay well inside their 2.6 m [E] prompt radius).
  Object.freeze({ x: LEVEL_CONSTANTS.BONFIRE_POS.x, z: LEVEL_CONSTANTS.BONFIRE_POS.z, radius: 0.72, height: 1.2 }),
  Object.freeze({ x: LEVEL_CONSTANTS.WEAPON_RACK_POS.x - 0.38, z: LEVEL_CONSTANTS.WEAPON_RACK_POS.z - 0.24, radius: 0.42, height: 1.6 }),
  Object.freeze({ x: LEVEL_CONSTANTS.WEAPON_RACK_POS.x + 0.38, z: LEVEL_CONSTANTS.WEAPON_RACK_POS.z + 0.24, radius: 0.42, height: 1.6 }),

  // 5 Gothic statues (3.1 m tall).
  Object.freeze({ x: -5.8, z: 2.5, radius: 0.78, height: 3.1 }),
  Object.freeze({ x: -7.8, z: -39, radius: 0.78, height: 3.1 }),
  Object.freeze({ x: 7.8, z: -50, radius: 0.78, height: 3.1 }),
  Object.freeze({ x: -7.2, z: -96.5, radius: 0.78, height: 3.1 }),
  Object.freeze({ x: 7.2, z: -96.5, radius: 0.78, height: 3.1 }),

  // 3 Brass candleholder clusters.
  Object.freeze({ x: -5.0, z: 2.4, radius: 0.28, height: 0.6 }),
  Object.freeze({ x: -7.0, z: -39, radius: 0.28, height: 0.6 }),
  Object.freeze({ x: 7.0, z: -50, radius: 0.28, height: 0.6 }),

  // 6 Iron braziers.
  Object.freeze({ x: -7.5, z: -44, radius: 0.42, height: 1.5 }),
  Object.freeze({ x: 3.6, z: -72, radius: 0.42, height: 1.5 }),
  Object.freeze({ x: -3.8, z: -86.2, radius: 0.42, height: 1.5 }),
  Object.freeze({ x: 3.8, z: -86.2, radius: 0.42, height: 1.5 }),
  // Summoner NPC seated stone slab right before the fog gate.
  Object.freeze({ x: -2.9, z: -83.8, radius: 0.62, height: 1.4 }),
  Object.freeze({ x: -5.2, z: -94.5, radius: 0.42, height: 1.5 }),
  Object.freeze({ x: 5.2, z: -94.5, radius: 0.42, height: 1.5 }),

  // 17 Roadside gravestones.
  Object.freeze({ x: -6.0, z: -4.2, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: -6.2, z: -7.4, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: 6.1, z: -1.6, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: 6.0, z: -6.4, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: -4.35, z: -13.8, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: 4.4, z: -16.8, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: -4.3, z: -23.2, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: 4.35, z: -26.4, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: -4.35, z: -28.2, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: -8.35, z: -32.4, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: -8.1, z: -38.6, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: -8.3, z: -47.4, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: -7.85, z: -55.4, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: 8.25, z: -33.1, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: 7.9, z: -40.6, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: 8.3, z: -47.2, radius: 0.36, height: 1.15 }),
  Object.freeze({ x: 7.85, z: -55.2, radius: 0.36, height: 1.15 }),
]);

const ARENA_COLLIDER: ArenaCircleCollider = Object.freeze({
  centerX: LEVEL_CONSTANTS.ARENA_CENTER.x,
  centerZ: LEVEL_CONSTANTS.ARENA_CENTER.z,
  radius: LEVEL_CONSTANTS.ARENA_RADIUS,
});

const FOG_GATE_COLLIDER: AABBCollider = Object.freeze({
  minX: -3.35,
  maxX: 3.35,
  minZ: -88.35,
  maxZ: -87.65,
  maxY: 5.2,
});

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** True when `pos` lies on or inside the circular boss arena (2D XZ). */
export function isInsideBossArena(pos: Vec2, arena: ArenaCircleCollider): boolean {
  if (!pos || !arena) return false;
  if (
    !Number.isFinite(pos.x) ||
    !Number.isFinite(pos.z) ||
    !Number.isFinite(arena.centerX) ||
    !Number.isFinite(arena.centerZ) ||
    !Number.isFinite(arena.radius)
  ) {
    return false;
  }
  const radius = Math.max(0, arena.radius);
  const dx = pos.x - arena.centerX;
  const dz = pos.z - arena.centerZ;
  return dx * dx + dz * dz <= radius * radius + 1e-6;
}

/**
 * Shared exact analytical layout for the 90 m road, courtyard, bridge,
 * vestibule, and 18 m boss arena. Every call returns a fresh mutable wrapper
 * so level fog-gate sealing state cannot leak between instances/tests.
 */
export function createRoadWorldColliders(): WorldColliders {
  return {
    aabbs: ROAD_AABBS,
    cylinders: COURTYARD_PILLARS,
    arena: ARENA_COLLIDER,
    fogGateClosed: false,
    fogGateCollider: FOG_GATE_COLLIDER,
  };
}

const scratchPoint = { x: 0, z: 0 };

/** Analytical circle-vs-AABB push-out in XZ; writes resolved point to scratchPoint. */
function pushOutOfAabb(
  x: number,
  z: number,
  radius: number,
  box: AABBCollider,
): void {
  const minX = finiteOr(box.minX, 0);
  const maxX = finiteOr(box.maxX, 0);
  const minZ = finiteOr(box.minZ, 0);
  const maxZ = finiteOr(box.maxZ, 0);
  if (minX > maxX || minZ > maxZ) {
    scratchPoint.x = x;
    scratchPoint.z = z;
    return;
  }

  const closestX = clamp(x, minX, maxX);
  const closestZ = clamp(z, minZ, maxZ);
  const dx = x - closestX;
  const dz = z - closestZ;
  const distSq = dx * dx + dz * dz;
  const radiusSq = radius * radius;

  if (distSq >= radiusSq - 1e-12) {
    scratchPoint.x = x;
    scratchPoint.z = z;
    return;
  }

  if (distSq > 1e-12) {
    const dist = Math.sqrt(distSq);
    const push = radius - dist;
    if (dist > 1e-9 && Number.isFinite(push)) {
      scratchPoint.x = x + (dx / dist) * push;
      scratchPoint.z = z + (dz / dist) * push;
      return;
    }
  }

  // Center is inside (or exactly on a face of) the box: exit via the nearest face.
  const toLeft = x - (minX - radius);
  const toRight = maxX + radius - x;
  const toNear = z - (minZ - radius);
  const toFar = maxZ + radius - z;

  let best = toLeft;
  let outX = minX - radius;
  let outZ = z;
  if (toRight < best) {
    best = toRight;
    outX = maxX + radius;
    outZ = z;
  }
  if (toNear < best) {
    best = toNear;
    outX = x;
    outZ = minZ - radius;
  }
  if (toFar < best) {
    outX = x;
    outZ = maxZ + radius;
  }

  scratchPoint.x = Number.isFinite(outX) ? outX : x;
  scratchPoint.z = Number.isFinite(outZ) ? outZ : z;
}

/** Analytical circle-vs-cylinder push-out in XZ; writes resolved point to scratchPoint. */
function pushOutOfCylinder(
  x: number,
  z: number,
  radius: number,
  cylinder: CylinderCollider,
): void {
  const cx = finiteOr(cylinder.x, 0);
  const cz = finiteOr(cylinder.z, 0);
  const cylinderRadius = Number.isFinite(cylinder.radius)
    ? Math.max(0, cylinder.radius)
    : 0;
  const minDist = radius + cylinderRadius;
  if (minDist <= 0) {
    scratchPoint.x = x;
    scratchPoint.z = z;
    return;
  }

  const dx = x - cx;
  const dz = z - cz;
  const distSq = dx * dx + dz * dz;
  if (distSq >= minDist * minDist - 1e-12) {
    scratchPoint.x = x;
    scratchPoint.z = z;
    return;
  }

  const dist = Math.sqrt(Math.max(0, distSq));
  if (dist > 1e-7) {
    scratchPoint.x = cx + (dx / dist) * minDist;
    scratchPoint.z = cz + (dz / dist) * minDist;
    return;
  }

  // Degenerate overlap at the exact pillar center: push along +X.
  scratchPoint.x = cx + minDist;
  scratchPoint.z = cz;
}

/**
 * Resolve a player/entity XZ circle from `current` toward `desired` against
 * all AABBs (plus the fog gate when sealed), courtyard cylinders, and the
 * circular boss arena wall. Returns the resolved position in `out` while
 * preserving `desired.y`. Guards NaN and never tunnels through walls.
 */
export function resolveCircleMovement(
  current: Vec3,
  desired: Vec3,
  radius: number,
  colliders: WorldColliders,
  out: Vec3,
): void {
  const safeRadius = Number.isFinite(radius) ? Math.max(0, radius) : 0;
  const startX = finiteOr(current.x, 0);
  const startZ = finiteOr(current.z, 0);
  const targetX = finiteOr(desired.x, startX);
  const targetZ = finiteOr(desired.z, startZ);
  const outY = finiteOr(desired.y, finiteOr(current.y, 0));

  const moveX = targetX - startX;
  const moveZ = targetZ - startZ;
  const moveLen = Math.hypot(moveX, moveZ);
  const steps = Math.min(
    MAX_SUBSTEPS,
    Math.max(1, Math.ceil(moveLen / MAX_SUBSTEP_DIST)),
  );
  const stepX = moveX / steps;
  const stepZ = moveZ / steps;

  const arena = colliders.arena;
  const arenaValid =
    !!arena &&
    Number.isFinite(arena.centerX) &&
    Number.isFinite(arena.centerZ) &&
    Number.isFinite(arena.radius) &&
    arena.radius > 0;
  const arenaMaxDist = arenaValid ? Math.max(0, arena.radius - safeRadius) : 0;
  const arenaInsideSq = arenaValid
    ? Math.max(0, arena.radius - 0.1) * Math.max(0, arena.radius - 0.1)
    : 0;
  const sealed = colliders.fogGateClosed === true;
  const fogGateBox = sealed ? colliders.fogGateCollider : null;

  let x = startX;
  let z = startZ;

  for (let step = 0; step < steps; step++) {
    x += stepX;
    z += stepZ;

    // Solid AABB walls (+ closed fog gate) — a few relaxation passes handle corners.
    for (let pass = 0; pass < 3; pass++) {
      const aabbs = colliders.aabbs;
      let changed = false;
      for (let i = 0; i < aabbs.length; i++) {
        const box = aabbs[i];
        if (!box) continue;
        pushOutOfAabb(x, z, safeRadius, box);
        if (scratchPoint.x !== x || scratchPoint.z !== z) {
          x = scratchPoint.x;
          z = scratchPoint.z;
          changed = true;
        }
      }
      if (fogGateBox) {
        pushOutOfAabb(x, z, safeRadius, fogGateBox);
        if (scratchPoint.x !== x || scratchPoint.z !== z) {
          x = scratchPoint.x;
          z = scratchPoint.z;
          changed = true;
        }
      }
      for (let i = 0; i < colliders.cylinders.length; i++) {
        const cylinder = colliders.cylinders[i];
        if (!cylinder) continue;
        pushOutOfCylinder(x, z, safeRadius, cylinder);
        if (scratchPoint.x !== x || scratchPoint.z !== z) {
          x = scratchPoint.x;
          z = scratchPoint.z;
          changed = true;
        }
      }
      for (let i = 0; i < STATIC_PROP_CYLINDERS.length; i++) {
        const prop = STATIC_PROP_CYLINDERS[i];
        if (!prop) continue;
        pushOutOfCylinder(x, z, safeRadius, prop);
        if (scratchPoint.x !== x || scratchPoint.z !== z) {
          x = scratchPoint.x;
          z = scratchPoint.z;
          changed = true;
        }
      }
      if (!changed) break;
    }

    // Smooth circular arena wall, with a doorway opening when the fog gate is open.
    if (arenaValid) {
      const inDoorway =
        !sealed &&
        Math.abs(x) <= DOORWAY_HALF_WIDTH &&
        z >= DOORWAY_MIN_Z &&
        z <= DOORWAY_MAX_Z;

      if (!inDoorway) {
        const dx = x - arena.centerX;
        const dz = z - arena.centerZ;
        const distSq = dx * dx + dz * dz;
        const insideArena =
          z <= ARENA_INSIDE_Z || (sealed && distSq <= arenaInsideSq);

        if (insideArena) {
          const maxDistSq = arenaMaxDist * arenaMaxDist;
          if (distSq > maxDistSq) {
            const dist = Math.sqrt(distSq);
            if (dist > 1e-7) {
              x = arena.centerX + (dx / dist) * arenaMaxDist;
              z = arena.centerZ + (dz / dist) * arenaMaxDist;
            } else {
              x = arena.centerX;
              z = arena.centerZ;
            }
          }
        }
      }
    }
  }

  out.x = Number.isFinite(x) ? x : startX;
  out.y = outY;
  out.z = Number.isFinite(z) ? z : startZ;
}

/**
 * Returns the earliest segment parameter t in [0, 1] where the XZ segment
 * enters `box` inflated by `padding`, or Infinity when there is no hit.
 * An origin already inside the inflated box returns 0.
 */
function segmentAabbEntry(
  ox: number,
  oz: number,
  dx: number,
  dz: number,
  box: AABBCollider,
  padding: number,
): number {
  const minX = finiteOr(box.minX, 0) - padding;
  const maxX = finiteOr(box.maxX, 0) + padding;
  const minZ = finiteOr(box.minZ, 0) - padding;
  const maxZ = finiteOr(box.maxZ, 0) + padding;
  if (minX > maxX || minZ > maxZ) return Number.POSITIVE_INFINITY;
  if (ox >= minX && ox <= maxX && oz >= minZ && oz <= maxZ) return 0;

  let tMin = 0;
  let tMax = 1;

  if (Math.abs(dx) < 1e-9) {
    if (ox < minX || ox > maxX) return Number.POSITIVE_INFINITY;
  } else {
    let t1 = (minX - ox) / dx;
    let t2 = (maxX - ox) / dx;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return Number.POSITIVE_INFINITY;
  }

  if (Math.abs(dz) < 1e-9) {
    if (oz < minZ || oz > maxZ) return Number.POSITIVE_INFINITY;
  } else {
    let t1 = (minZ - oz) / dz;
    let t2 = (maxZ - oz) / dz;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return Number.POSITIVE_INFINITY;
  }

  if (tMax < 0) return Number.POSITIVE_INFINITY;
  return tMin;
}

/**
 * Pull the third-person camera inward along `origin -> desired` whenever the
 * desired position would clip outside the arena wall (`radius - 0.6`), behind
 * a sealed fog gate, or inside any wall AABB.
 */
export function clampCameraToWorld(
  origin: Vec3,
  desired: Vec3,
  colliders: WorldColliders,
  out: Vec3,
): void {
  const ox = finiteOr(origin.x, 0);
  const oy = finiteOr(origin.y, 0);
  const oz = finiteOr(origin.z, 0);
  const tx = finiteOr(desired.x, ox);
  const ty = finiteOr(desired.y, oy);
  const tz = finiteOr(desired.z, oz);

  const segX = tx - ox;
  const segY = ty - oy;
  const segZ = tz - oz;
  let tMax = 1;

  // Circular arena wall (only when the origin is inside the padded circle).
  const arena = colliders.arena;
  if (arena && Number.isFinite(arena.radius) && arena.radius > 0) {
    const radius = Math.max(0, arena.radius - CAMERA_ARENA_PADDING);
    const ocx = ox - arena.centerX;
    const ocz = oz - arena.centerZ;
    const originDistSq = ocx * ocx + ocz * ocz;
    if (radius > 0 && originDistSq <= radius * radius) {
      const a = segX * segX + segZ * segZ;
      if (a > 1e-10) {
        const b = ocx * segX + ocz * segZ;
        const c = originDistSq - radius * radius;
        const disc = b * b - a * c;
        if (disc >= 0) {
          const tExit = (-b + Math.sqrt(disc)) / a;
          if (tExit >= 0 && tExit < tMax) {
            tMax = tExit;
          }
        }
      }
    }
  }

  // Sealed fog gate: never let the camera cross the gate plane.
  if (colliders.fogGateClosed === true) {
    const gateZ = FOG_GATE_Z;
    const desiredZ = oz + segZ;
    if ((oz - gateZ) * (desiredZ - gateZ) < 0 && Math.abs(segZ) > 1e-9) {
      const originSide = oz <= gateZ ? -1 : 1;
      const targetZ = gateZ + originSide * CAMERA_FOG_MARGIN;
      const tGate = (targetZ - oz) / segZ;
      if (tGate >= 0 && tGate < tMax) {
        tMax = tGate;
      }
    }
  }

  // Wall AABBs (+ the closed fog gate collider) inflated by a camera radius.
  const aabbs = colliders.aabbs;
  for (let i = 0; i < aabbs.length; i++) {
    const box = aabbs[i];
    if (!box) continue;
    const tEntry = segmentAabbEntry(ox, oz, segX, segZ, box, CAMERA_WALL_PADDING);
    if (tEntry < tMax) {
      tMax = tEntry;
    }
  }
  if (colliders.fogGateClosed === true && colliders.fogGateCollider) {
    const tEntry = segmentAabbEntry(
      ox,
      oz,
      segX,
      segZ,
      colliders.fogGateCollider,
      CAMERA_WALL_PADDING,
    );
    if (tEntry < tMax) {
      tMax = tEntry;
    }
  }

  if (!Number.isFinite(tMax)) tMax = 0;
  if (tMax < 0) tMax = 0;
  if (tMax > 1) tMax = 1;

  const outX = ox + segX * tMax;
  const outY = oy + segY * tMax;
  const outZ = oz + segZ * tMax;

  out.x = Number.isFinite(outX) ? outX : ox;
  out.y = Number.isFinite(outY) ? outY : oy;
  out.z = Number.isFinite(outZ) ? outZ : oz;
}
