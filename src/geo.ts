// geo.ts — projection + polygon utilities for the chicago3d pipeline.
// Local coordinate system: x = east (meters), z = south (meters), y = up (meters).
// Equirectangular projection anchored at (lat0, lon0); fine for a ~40km city extent.

export const DEG = Math.PI / 180;

/** Meters per degree of latitude at a given latitude (good to ~1m over city scales). */
export function mPerDegLat(lat: number): number {
  const p = lat * DEG;
  return 111132.95 - 566.05 * Math.cos(2 * p) + 1.2 * Math.cos(4 * p);
}

/** Meters per degree of longitude at a given latitude. */
export function mPerDegLon(lat: number): number {
  return mPerDegLat(lat) * Math.cos(lat * DEG);
}

export class Projection {
  constructor(public lat0: number, public lon0: number) {}

  /** [lon, lat] -> [x, z] in meters (x east, z south). */
  project(lon: number, lat: number): [number, number] {
    return [(lon - this.lon0) * mPerDegLon(this.lat0), -(lat - this.lat0) * mPerDegLat(this.lat0)];
  }

  /** [x, z] in meters -> [lon, lat]. */
  unproject(x: number, z: number): [number, number] {
    return [this.lon0 + x / mPerDegLon(this.lat0), this.lat0 - z / mPerDegLat(this.lat0)];
  }
}

export type Ring = [number, number][]; // [x, z] pairs

/** Signed area of a ring in the (x, z) plane. > 0 for one winding, < 0 for the other. */
export function signedArea(ring: Ring): number {
  let a = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % n];
    a += x1 * z2 - x2 * z1;
  }
  return a / 2;
}

/** Force ring winding: sign +1 => signed area > 0, sign -1 => signed area < 0. */
export function ensureWinding(ring: Ring, sign: 1 | -1): Ring {
  return signedArea(ring) * sign < 0 ? [...ring].reverse() : ring;
}

export function ringAreaAbs(ring: Ring): number {
  return Math.abs(signedArea(ring));
}

/** Ring centroid (average of vertices — good enough for tile assignment). */
export function ringCentroid(ring: Ring): [number, number] {
  let x = 0;
  let z = 0;
  for (const [px, pz] of ring) {
    x += px;
    z += pz;
  }
  return [x / ring.length, z / ring.length];
}

/** Douglas–Peucker simplification on [x, z] points. Keeps >= 3 points (closes rings). */
export function simplifyRing(points: Ring, tol: number): Ring {
  if (points.length <= 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let maxD = -1;
    let idx = -1;
    const [ax, az] = points[a];
    const [bx, bz] = points[b];
    const dx = bx - ax;
    const dz = bz - az;
    const len2 = dx * dx + dz * dz || 1e-12;
    for (let i = a + 1; i < b; i++) {
      const [px, pz] = points[i];
      // perpendicular distance to segment
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2));
      const cx = ax + t * dx;
      const cz = az + t * dz;
      const d = Math.hypot(px - cx, pz - cz);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > tol && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out: Ring = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
  return out.length >= 3 ? out : points;
}

/** Close a ring if first != last point (OSM ways usually are closed; be safe). */
export function closeRing(points: Ring): Ring {
  if (points.length >= 3) {
    const [fx, fz] = points[0];
    const [lx, lz] = points[points.length - 1];
    if (Math.abs(fx - lx) > 1e-9 || Math.abs(fz - lz) > 1e-9) points.push([fx, fz]);
  }
  return points;
}

/** Deterministic 32-bit hash of a string (for per-building seeding). */
export function hashString(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Mulberry32 PRNG — deterministic per seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hexToRgb(hex: string): [number, number, number] {
  const v = parseInt(hex.slice(1), 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}