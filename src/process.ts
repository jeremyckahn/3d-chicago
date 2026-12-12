// process.ts — turn OpenStreetMap GeoJSON features into triangle soup for the GLB exporter.
// Coordinate system: x = east (m), z = south (m), y = up (m). Right-handed.
// Winding conventions (verified against glTF CCW-front-face rule):
//   - outer building rings: signed area (x,z shoelace) > 0; holes: < 0
//   - wall normal for edge delta (dx,dz) is (dz,-dx)/len  -> outward for that winding
//   - roof triangles from earcut are reversed so normals point +y
//   - road quads ordered (L_i, L_{i+1}, R_{i+1}, R_i) with segment normal (-dz,dx) point +y

import earcut from 'earcut';
import { BoundaryMask } from './boundary';
import type { PrimInput } from './gltf';
import {
  Projection,
  type Ring,
  closeRing,
  ensureWinding,
  hashString,
  hexToRgb,
  mulberry32,
  ringAreaAbs,
  simplifyRing,
} from './geo';

export const CONFIG = {
  minBuildingArea: 15, // m^2 — skip sheds/tiny garages
  simplifyTol: 0.5, // m, Douglas–Peucker on building rings
  roadSimplifyTol: 0.35, // m
  floorHeight: 3.2, // m per level when building:levels is used
  defaultHeight: 8, // m for untagged buildings
  minHeight: 2,
  maxHeight: 600,
  y: { water: 0.12, park: 0.22, road: 0.34, buildingBase: -0.4 },
  // Boundary filtering: keep only features inside the city boundary (or within
  // the context ring just outside it). Set boundaryFilter=false for the raw
  // fetch-bbox extent (includes neighboring suburbs).
  boundaryFilter: true,
  contextRadiusM: 800, // fringe kept outside the boundary
  maskCellM: 150, // mask raster resolution
};

type RGB = [number, number, number];

const BUILDING_PALETTE = [
  '#9a938a', '#a89f91', '#8f8a80', '#8a6f5c', '#7d6353', '#96705d',
  '#6e7f8d', '#5d6e7c', '#7c8a96', '#b0aca2', '#a3a099', '#87817a',
];
const ROAD_COLORS: Record<string, string> = {
  motorway: '#33363b',
  trunk: '#373a3f',
  primary: '#3b3e43',
  secondary: '#43464b',
  tertiary: '#4b4e53',
};
const ROAD_WIDTHS: Record<string, number> = {
  motorway: 26,
  trunk: 22,
  primary: 17,
  secondary: 13,
  tertiary: 10,
};
const WATER_COLOR: RGB = hexToRgb('#2b6c99');
const PARK_COLOR: RGB = hexToRgb('#4d7a49');
const WOOD_COLOR: RGB = hexToRgb('#3f6640');
export const GROUND_COLOR: RGB = hexToRgb('#575b52');

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Growable float32 buffer. */
class F32 {
  data = new Float32Array(4096);
  len = 0;
  private ensure(n: number): void {
    if (this.len + n <= this.data.length) return;
    let cap = this.data.length * 2;
    while (cap < this.len + n) cap *= 2;
    const next = new Float32Array(cap);
    next.set(this.data.subarray(0, this.len));
    this.data = next;
  }
  push(...vals: number[]): void {
    this.ensure(vals.length);
    for (const v of vals) this.data[this.len++] = v;
  }
  out(): Float32Array {
    return this.data.slice(0, this.len);
  }
}

export class MeshBuilder {
  pos = new F32();
  col = new F32();

  get vertexCount(): number {
    return this.pos.len / 3;
  }
  get triangleCount(): number {
    return this.pos.len / 9;
  }

  // Normals are intentionally NOT stored: geometry is flat-shaded and glTF
  // consumers (GLTFast, Godot, Blender) derive normals from winding order.
  // The web viewer calls computeVertexNormals() after load.
  vert(x: number, y: number, z: number, _nx: number, _ny: number, _nz: number, c: RGB, a = 1): void {
    this.pos.push(x, y, z);
    this.col.push(c[0], c[1], c[2], a);
  }

  tri(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    nx: number, ny: number, nz: number,
    c: RGB, a = 1,
  ): void {
    this.vert(ax, ay, az, nx, ny, nz, c, a);
    this.vert(bx, by, bz, nx, ny, nz, c, a);
    this.vert(cx, cy, cz, nx, ny, nz, c, a);
  }

  /** Quad a->b->c->d (in order around the quad) split as (a,b,c)+(a,c,d). */
  quad(
    a: [number, number, number], b: [number, number, number],
    c: [number, number, number], d: [number, number, number],
    nx: number, ny: number, nz: number, colr: RGB, alpha = 1,
  ): void {
    this.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], nx, ny, nz, colr, alpha);
    this.tri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2], nx, ny, nz, colr, alpha);
  }

  build(name: string, material = 0): PrimInput {
    const colors = new Uint8Array(this.col.len);
    for (let i = 0; i < this.col.len; i++) {
      colors[i] = Math.max(0, Math.min(255, Math.round(this.col.data[i] * 255)));
    }
    return { name, positions: this.pos.out(), colors, material };
  }
}

// ---------------------------------------------------------------------------
// height + color

const HEIGHT_BY_TYPE: Record<string, number> = {
  garage: 3, shed: 3, roof: 2, bungalow: 4, house: 7, detached: 7, residential: 7,
  terrace: 7, semidetached_house: 7, homes: 7, apartments: 13, hotel: 16,
  office: 12, commercial: 10, retail: 8, industrial: 9, warehouse: 9, church: 14,
  cathedral: 18, university: 12, school: 9, hospital: 14, train_station: 12,
  hangar: 12, greenhouse: 5, sty: 4, slurry_tank: 6, tank: 8,
};

export function buildingHeight(tags: Record<string, string | undefined>): number {
  const h = parseFloat(tags['building:height'] ?? tags['height'] ?? '');
  if (Number.isFinite(h) && h > 0) {
    return Math.min(Math.max(h, CONFIG.minHeight), CONFIG.maxHeight);
  }
  const lv = parseFloat(tags['building:levels'] ?? '');
  if (Number.isFinite(lv) && lv > 0) {
    return Math.min(Math.max(lv * CONFIG.floorHeight, CONFIG.minHeight), CONFIG.maxHeight);
  }
  return HEIGHT_BY_TYPE[tags['building'] ?? ''] ?? CONFIG.defaultHeight;
}

export function buildingColor(id: string): { wall: RGB; roof: RGB } {
  const rng = mulberry32(hashString(id));
  const base = hexToRgb(BUILDING_PALETTE[Math.floor(rng() * BUILDING_PALETTE.length)]);
  const j = (): number => 1 + (rng() - 0.5) * 0.14;
  const wall: RGB = [clamp01(base[0] * j()), clamp01(base[1] * j()), clamp01(base[2] * j())];
  const roofScale = 0.6 + rng() * 0.12;
  const roof: RGB = [wall[0] * roofScale, wall[1] * roofScale, wall[2] * roofScale];
  return { wall, roof };
}

// ---------------------------------------------------------------------------
// geometry builders

/** Triangulate a ring-with-holes (earcut); returns flat [x,z,...] and triangle indices. */
function triangulateRing(outer: Ring, holes: Ring[]): { flat: number[]; tris: Uint16Array | number[] } {
  const flat: number[] = [];
  const holeStarts: number[] = [];
  for (const [x, z] of outer) flat.push(x, z);
  for (const h of holes) {
    holeStarts.push(flat.length / 2);
    for (const [x, z] of h) flat.push(x, z);
  }
  const tris = earcut(flat, holeStarts, 2);
  return { flat, tris };
}

/** Flat (horizontal) polygon at height y. Triangles reversed vs earcut order => +y normals. */
function addFlatPolygon(mb: MeshBuilder, outer: Ring, holes: Ring[], y: number, color: RGB, alpha = 1): void {
  const { flat, tris } = triangulateRing(outer, holes);
  for (let i = 0; i < tris.length; i += 3) {
    const a = tris[i];
    const b = tris[i + 2]; // reversed winding for +y normal
    const c = tris[i + 1];
    mb.tri(
      flat[2 * a], y, flat[2 * a + 1],
      flat[2 * b], y, flat[2 * b + 1],
      flat[2 * c], y, flat[2 * c + 1],
      0, 1, 0, color, alpha,
    );
  }
}

/** Extrude a ring (with holes) from baseY to topY. Outer winding +, holes -. */
function extrudeBuilding(
  mb: MeshBuilder, outer: Ring, holes: Ring[],
  baseY: number, topY: number, wall: RGB, roof: RGB,
): void {
  addFlatPolygon(mb, outer, holes, topY, roof);
  const wallRing = (ring: Ring): void => {
    for (let i = 0; i < ring.length - 1; i++) {
      const [x1, z1] = ring[i];
      const [x2, z2] = ring[i + 1];
      const dx = x2 - x1;
      const dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      if (len < 1e-6) continue;
      mb.quad(
        [x1, baseY, z1], [x1, topY, z1], [x2, topY, z2], [x2, baseY, z2],
        dz / len, 0, -dx / len, wall,
      );
    }
  };
  wallRing(outer);
  for (const h of holes) wallRing(h);
}

/** Road/water ribbon along an open polyline [x,z][]. */
function addRoad(mb: MeshBuilder, pts: Ring, width: number, color: RGB, y = CONFIG.y.road): void {
  const n = pts.length;
  if (n < 2) return;
  const hw = width / 2;
  const segN: [number, number][] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1][0] - pts[i][0];
    const dz = pts[i + 1][1] - pts[i][1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) {
      segN.push(segN.length ? segN[segN.length - 1] : [0, 1]);
      continue;
    }
    segN.push([-dz / len, dx / len]);
  }
  const L: [number, number][] = [];
  const R: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    let nx: number;
    let nz: number;
    if (i === 0) {
      [nx, nz] = segN[0];
    } else if (i === n - 1) {
      [nx, nz] = segN[segN.length - 1];
    } else {
      const a = segN[i - 1];
      const b = segN[i];
      const ax = a[0] + b[0];
      const az = a[1] + b[1];
      const al = Math.hypot(ax, az);
      if (al < 0.15) {
        nx = a[0];
        nz = a[1];
      } else {
        nx = ax / al;
        nz = az / al;
        const dot = nx * a[0] + nz * a[1];
        const miter = Math.min(2.0, 1 / Math.max(0.35, dot));
        nx *= miter;
        nz *= miter;
      }
    }
    L.push([pts[i][0] + nx * hw, pts[i][1] + nz * hw]);
    R.push([pts[i][0] - nx * hw, pts[i][1] - nz * hw]);
  }
  for (let i = 0; i < n - 1; i++) {
    mb.quad(
      [L[i][0], y, L[i][1]], [L[i + 1][0], y, L[i + 1][1]],
      [R[i + 1][0], y, R[i + 1][1]], [R[i][0], y, R[i][1]],
      0, 1, 0, color,
    );
  }
}

// ---------------------------------------------------------------------------
// feature -> geometry

interface TileBox {
  r: number;
  c: number;
  s: number;
  w: number;
  n: number;
  e: number;
}

export interface TileStats {
  buildings: number;
  roads: number;
  water: number;
  parks: number;
  skippedSmall: number;
  skippedNotOwned: number;
  skippedDup: number;
  skippedOutside: number;
}

export interface ProcessResult {
  opaque: MeshBuilder;
  water: MeshBuilder;
  stats: TileStats;
}

/** Is `x` a single [lon, lat] point? */
function isPoint(x: unknown): boolean {
  return (
    Array.isArray(x) &&
    x.length >= 2 &&
    typeof x[0] === 'number' &&
    typeof x[1] === 'number'
  );
}

/** Average lon/lat of a feature's first ring/line (cheap tile-assignment proxy). */
function featureCentroidLonLat(geometry: any): [number, number] | null {
  if (!geometry || !geometry.coordinates) return null;
  // Drill into Polygon/MultiPolygon/MultiLineString until we hold ONE line/ring
  // (an array of [lon, lat] points). Handles: LineString, MultiLineString,
  // Polygon, MultiPolygon.
  let c: unknown = geometry.coordinates;
  let guard = 0;
  while (Array.isArray(c) && c.length > 0 && !isPoint((c as unknown[])[0]) && guard++ < 4) {
    c = (c as unknown[])[0];
  }
  if (!Array.isArray(c) || c.length === 0 || !isPoint(c[0])) return null;
  const ring = c as [number, number][];
  let lon = 0;
  let lat = 0;
  const count = Math.min(ring.length, 50);
  for (let i = 0; i < count; i++) {
    lon += ring[i][0];
    lat += ring[i][1];
  }
  return [lon / count, lat / count];
}

/** Project a GeoJSON ring ([lon,lat][]) to projected [x,z][]; drop closing dup; simplify. */
function prepRing(ring: [number, number][], proj: Projection, tol: number): Ring {
  let pts: Ring = ring.map(([lon, lat]) => proj.project(lon, lat));
  if (pts.length > 1) {
    const [fx, fz] = pts[0];
    const [lx, lz] = pts[pts.length - 1];
    if (Math.abs(fx - lx) < 1e-6 && Math.abs(fz - lz) < 1e-6) pts = pts.slice(0, -1); // strip closing dup
  }
  if (pts.length >= 4) pts = simplifyRing(pts, tol);
  // drop near-duplicate consecutive points
  const out: Ring = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last || Math.abs(last[0] - p[0]) > 0.05 || Math.abs(last[1] - p[1]) > 0.05) out.push(p);
  }
  if (out.length >= 3) closeRing(out);
  return out;
}

/** Sample points from every ring/line of a polygon or line geometry (boundary checks). */
function sampleRingPoints(geometry: any, maxSamples = 20000): [number, number][] {
  const rings: [number, number][][] = [];
  if (!geometry) return rings;
  if (geometry.type === 'Polygon') rings.push(...geometry.coordinates);
  else if (geometry.type === 'MultiPolygon') {
    for (const poly of geometry.coordinates) rings.push(...poly);
  } else if (geometry.type === 'LineString') rings.push(geometry.coordinates);
  else if (geometry.type === 'MultiLineString') rings.push(...geometry.coordinates);
  const total = rings.reduce((s, r) => s + r.length, 0);
  if (total === 0) return [];
  const step = Math.max(1, Math.ceil(total / maxSamples));
  const out: [number, number][] = [];
  let i = 0;
  for (const ring of rings) {
    for (const p of ring) {
      if (i++ % step === 0) out.push(p);
    }
  }
  return out;
}

/** Center of a geometry's bbox clipped to the fetch extent (orphan assignment). */
function geometryBboxCenterInExtent(
  geometry: any,
  bbox: { s: number; w: number; n: number; e: number },
): [number, number] | null {
  let minLon = 999;
  let maxLon = -999;
  let minLat = 999;
  let maxLat = -999;
  const walk = (c: unknown[]): void => {
    for (const item of c) {
      if (typeof (item as number[])[0] === 'number') {
        const [lon, lat] = item as number[];
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      } else {
        walk(item as unknown[]);
      }
    }
  };
  walk(geometry.coordinates);
  const iW = Math.max(minLon, bbox.w);
  const iE = Math.min(maxLon, bbox.e);
  const iS = Math.max(minLat, bbox.s);
  const iN = Math.min(maxLat, bbox.n);
  if (iW > iE || iS > iN) return null;
  return [(iW + iE) / 2, (iS + iN) / 2];
}

export function processTile(
  tile: TileBox,
  tiles: TileBox[],
  bbox: { s: number; w: number; n: number; e: number },
  proj: Projection,
  collections: Record<string, { features: any[] } | undefined>,
  claimed: Set<string>,
  mask?: BoundaryMask | null,
): ProcessResult {
  const opaque = new MeshBuilder();
  const water = new MeshBuilder();
  const stats: TileStats = {
    buildings: 0,
    roads: 0,
    water: 0,
    parks: 0,
    skippedSmall: 0,
    skippedNotOwned: 0,
    skippedDup: 0,
    skippedOutside: 0,
  };

  const dLat = (bbox.n - bbox.s) / tiles.length ** 0.5;
  const dLon = (bbox.e - bbox.w) / tiles.length ** 0.5;
  const gridN = Math.round(Math.sqrt(tiles.length));

  /** Which tile owns a lon/lat point (clamped into the extent)? */
  const ownerTile = (lon: number, lat: number): TileBox | null => {
    const clon = Math.min(Math.max(lon, bbox.w), bbox.e);
    const clat = Math.min(Math.max(lat, bbox.s), bbox.n);
    const r = Math.min(gridN - 1, Math.max(0, Math.floor((clat - bbox.s) / dLat)));
    const c = Math.min(gridN - 1, Math.max(0, Math.floor((clon - bbox.w) / dLon)));
    return tiles.find((t) => t.r === r && t.c === c) ?? null;
  };

  const handle = (cat: string, feature: any): void => {
    const p = feature.properties ?? {};
    const id: string = p.id ?? `anon/${cat}/${stats.buildings + stats.roads + stats.water + stats.parks}`;
    if (claimed.has(id)) {
      stats.skippedDup++;
      return;
    }
    const centroid = featureCentroidLonLat(feature.geometry);
    if (!centroid) return;
    const centroidInside =
      centroid[1] >= bbox.s && centroid[1] <= bbox.n && centroid[0] >= bbox.w && centroid[0] <= bbox.e;
    let owner: TileBox | null;
    if (centroidInside) {
      owner = ownerTile(centroid[0], centroid[1]);
    } else {
      // Orphan feature (centroid outside the fetch extent, e.g. Lake Michigan):
      // assign by the center of its intersection with the extent, so it lands
      // in the tile where it is actually visible (downtown for the lake).
      const c = geometryBboxCenterInExtent(feature.geometry, bbox);
      owner = c ? ownerTile(c[0], c[1]) : null;
    }
    if (!owner || owner.r !== tile.r || owner.c !== tile.c) {
      stats.skippedNotOwned++;
      return; // another tile renders it
    }
    claimed.add(id);

    // Boundary filter: drop features outside the city (plus context ring).
    // Water/park polygons are kept if ANY of their points is inside the mask
    // (so Lake Michigan, whose centroid sits mid-lake, survives).
    if (mask) {
      const [cx, cz] = proj.project(centroid[0], centroid[1]);
      let ok = mask.keep(cx, cz);
      if (!ok && (cat === 'water' || cat === 'parks')) {
        for (const [lon, lat] of sampleRingPoints(feature.geometry)) {
          const [x, z] = proj.project(lon, lat);
          if (mask.keep(x, z)) {
            ok = true;
            break;
          }
        }
      }
      if (!ok) {
        stats.skippedOutside++;
        return;
      }
    }

    const g = feature.geometry;
    if (!g) return;

    if (cat === 'buildings') {
      if (g.type !== 'Polygon' && g.type !== 'MultiPolygon') return;
      const polys: [number, number][][][] = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
      let totalArea = 0;
      const prepared: { outer: Ring; holes: Ring[] }[] = [];
      for (const poly of polys) {
        if (!poly || !poly[0] || poly[0].length < 4) continue;
        const outer = ensureWinding(prepRing(poly[0], proj, CONFIG.simplifyTol), 1);
        if (outer.length < 4) continue;
        const holes: Ring[] = [];
        for (const h of poly.slice(1)) {
          if (!h || h.length < 4) continue;
          const hr = ensureWinding(prepRing(h, proj, CONFIG.simplifyTol), -1);
          if (hr.length >= 4) holes.push(hr);
        }
        const area = ringAreaAbs(outer);
        totalArea += area;
        prepared.push({ outer, holes });
      }
      if (totalArea < CONFIG.minBuildingArea) {
        stats.skippedSmall++;
        return;
      }
      const h = buildingHeight(p);
      const { wall, roof } = buildingColor(id);
      for (const { outer, holes } of prepared) {
        extrudeBuilding(opaque, outer, holes, CONFIG.y.buildingBase, h, wall, roof);
      }
      stats.buildings++;
      return;
    }

    if (cat === 'roads') {
      if (g.type !== 'LineString' && g.type !== 'MultiLineString') return;
      const lines: [number, number][][] = g.type === 'LineString' ? [g.coordinates] : g.coordinates;
      const width =
        Math.max(ROAD_WIDTHS[p.highway] ?? 10, (parseFloat(p.lanes ?? '') || 0) * 3.6);
      const color = hexToRgb(ROAD_COLORS[p.highway] ?? '#4b4e53');
      let any = false;
      for (const line of lines) {
        if (!line || line.length < 2) continue;
        let pts: Ring = line.map(([lon, lat]) => proj.project(lon, lat));
        pts = simplifyRing(pts, CONFIG.roadSimplifyTol);
        if (pts.length >= 2) {
          addRoad(opaque, pts, width, color);
          any = true;
        }
      }
      if (any) stats.roads++;
      return;
    }

    if (cat === 'water' || cat === 'parks') {
      // Waterways mapped as lines (the Chicago River branches, canals, streams)
      // render as blue ribbons; polygons render as flat water areas.
      if (g.type === 'LineString' || g.type === 'MultiLineString') {
        if (cat !== 'water') return;
        const lines: [number, number][][] = g.type === 'LineString' ? [g.coordinates] : g.coordinates;
        const width =
          parseFloat(p.width ?? '') || (p.waterway === 'river' || p.waterway === 'canal' ? 20 : 8);
        let any = false;
        for (const line of lines) {
          if (!line || line.length < 2) continue;
          let pts: Ring = line.map(([lon, lat]) => proj.project(lon, lat));
          pts = simplifyRing(pts, CONFIG.roadSimplifyTol);
          if (pts.length >= 2) {
            addRoad(water, pts, width, WATER_COLOR, CONFIG.y.water);
            any = true;
          }
        }
        if (any) stats.water++;
        return;
      }
      if (g.type !== 'Polygon' && g.type !== 'MultiPolygon') return;
      const polys: [number, number][][][] = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
      let any = false;
      for (const poly of polys) {
        if (!poly || !poly[0] || poly[0].length < 4) continue;
        // Per-fragment mask check: drop water/park fragments lying entirely
        // outside the boundary (e.g. suburban segments of big river relations).
        // The lake survives because its ring includes shoreline points.
        if (mask) {
          const ring = poly[0] as [number, number][];
          const step = Math.max(1, Math.ceil(ring.length / 600));
          let fragInside = false;
          for (let i = 0; i < ring.length; i += step) {
            const [x, z] = proj.project(ring[i][0], ring[i][1]);
            if (mask.keep(x, z)) {
              fragInside = true;
              break;
            }
          }
          if (!fragInside) continue;
        }
        const outer = ensureWinding(prepRing(poly[0], proj, CONFIG.simplifyTol), 1);
        if (outer.length < 4) continue;
        const holes: Ring[] = [];
        for (const h of poly.slice(1)) {
          if (!h || h.length < 4) continue;
          const hr = ensureWinding(prepRing(h, proj, CONFIG.simplifyTol), -1);
          if (hr.length >= 4) holes.push(hr);
        }
        if (cat === 'water') {
          addFlatPolygon(water, outer, holes, CONFIG.y.water, WATER_COLOR, 232 / 255);
        } else {
          const color = p.natural === 'wood' ? WOOD_COLOR : PARK_COLOR;
          addFlatPolygon(opaque, outer, holes, CONFIG.y.park, color);
        }
        any = true;
      }
      if (any) {
        if (cat === 'water') stats.water++;
        else stats.parks++;
      }
      return;
    }
  };

  for (const cat of ['buildings', 'roads', 'water', 'parks']) {
    const coll = collections[cat];
    if (!coll) continue;
    for (const feature of coll.features) handle(cat, feature);
  }

  return { opaque, water, stats };
}