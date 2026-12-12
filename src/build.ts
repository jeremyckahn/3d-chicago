// build.ts — convert cached OSM data into streamed GLB tiles + a manifest.
// Usage: npx tsx src/build.ts   (run src/fetch.ts first)

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import osmtogeojson from 'osmtogeojson';
import { fileURLToPath } from 'node:url';
import { BoundaryMask } from './boundary';
import { Projection } from './geo';
import { writeGlb, type PrimInput } from './gltf';
import { CONFIG, GROUND_COLOR, MeshBuilder, processTile } from './process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RAW = path.join(ROOT, 'data', 'raw');
const DIST = path.join(ROOT, 'dist');

interface TileBox {
  r: number;
  c: number;
  s: number;
  w: number;
  n: number;
  e: number;
}

interface TileManifestEntry {
  file: string;
  row: number;
  col: number;
  bbox: [number, number, number, number]; // s, w, n, e
  buildings: number;
  roads: number;
  water: number;
  parks: number;
  triangles: number;
  bytes: number;
}

function main(): void {
  const tilesPath = path.join(RAW, 'tiles.json');
  if (!existsSync(tilesPath)) {
    console.error('Missing data/raw/tiles.json — run `npx tsx src/fetch.ts` first.');
    process.exit(1);
  }
  const { bbox, tiles } = JSON.parse(readFileSync(tilesPath, 'utf8')) as {
    bbox: { s: number; w: number; n: number; e: number };
    tiles: TileBox[];
  };

  const lat0 = (bbox.s + bbox.n) / 2;
  const lon0 = (bbox.w + bbox.e) / 2;
  const proj = new Projection(lat0, lon0);

  // Boundary mask: keep only features inside the city boundary (+ context ring).
  let mask: BoundaryMask | null = null;
  if (CONFIG.boundaryFilter) {
    const boundaryPath = path.join(RAW, 'chicago-boundary.json');
    if (!existsSync(boundaryPath)) {
      console.error('boundaryFilter is on but data/raw/chicago-boundary.json is missing');
      process.exit(1);
    }
    const bj = JSON.parse(readFileSync(boundaryPath, 'utf8'));
    const geo = bj.features[0].geometry;
    const polys: [number, number][][][] =
      geo.type === 'Polygon' ? [geo.coordinates] : geo.coordinates;
    const projected = polys.map((poly) =>
      poly.map((ring) => ring.map(([lon, lat]: number[]) => proj.project(lon, lat) as [number, number])),
    );
    const [minX, minZ] = proj.project(bbox.w, bbox.n);
    const [maxX, maxZ] = proj.project(bbox.e, bbox.s);
    mask = new BoundaryMask(
      projected,
      { minX, maxX, minZ, maxZ },
      CONFIG.maskCellM,
      Math.round(CONFIG.contextRadiusM / CONFIG.maskCellM),
    );
    console.log(
      `boundary mask: ${(mask.coverage() * 100).toFixed(1)}% of extent kept ` +
        `(context ring ${CONFIG.contextRadiusM} m, cell ${CONFIG.maskCellM} m)`,
    );
  }

  mkdirSync(path.join(DIST, 'tiles'), { recursive: true });
  // Clean stale tiles from previous builds (config changes can alter which tiles have data).
  for (const f of readdirSync(path.join(DIST, 'tiles'))) {
    if (f.endsWith('.glb')) rmSync(path.join(DIST, 'tiles', f));
  }
  const claimed = new Set<string>();
  const manifestTiles: TileManifestEntry[] = [];
  let totBuildings = 0;
  let totRoads = 0;
  let totWater = 0;
  let totParks = 0;
  let totTriangles = 0;
  let totBytes = 0;
  let totSkipped = 0;
  let totOutside = 0;

  for (const t of tiles) {
    const collections: Record<string, { features: any[] } | undefined> = {};
    let present = 0;
    for (const cat of ['buildings', 'roads', 'water', 'parks']) {
      const f = path.join(RAW, `${cat}_r${t.r}_c${t.c}.osm.json`);
      if (!existsSync(f)) {
        console.warn(`  [warn] missing ${path.basename(f)} — skipping category`);
        continue;
      }
      const t0 = Date.now();
      const osm = JSON.parse(readFileSync(f, 'utf8'));
      collections[cat] = osmtogeojson(osm, { flatProperties: true, unbalanced: true }) as {
        features: any[];
      };
      console.log(
        `  tile r${t.r}c${t.c} ${cat}: ${collections[cat]!.features.length} features ` +
          `(${((Date.now() - t0) / 1000).toFixed(1)}s)`,
      );
      present++;
    }
    if (present === 0) {
      console.warn(`tile r${t.r}c${t.c}: no data at all — run fetch first`);
      continue;
    }

    const res = processTile(t, tiles, bbox, proj, collections, claimed, mask);
    const prims: PrimInput[] = [];
    if (res.opaque.vertexCount > 0) prims.push(res.opaque.build('opaque'));
    if (res.water.vertexCount > 0) prims.push(res.water.build('water', 1));

    if (prims.length === 0) {
      console.log(`tile r${t.r}c${t.c}: empty`);
      continue;
    }

    const glb = writeGlb(prims, `tile_r${t.r}c${t.c}`);
    const rel = `tiles/tile_r${t.r}c${t.c}.glb`;
    writeFileSync(path.join(DIST, rel), glb);

    const triangles = res.opaque.triangleCount + res.water.triangleCount;
    manifestTiles.push({
      file: rel,
      row: t.r,
      col: t.c,
      bbox: [t.s, t.w, t.n, t.e],
      buildings: res.stats.buildings,
      roads: res.stats.roads,
      water: res.stats.water,
      parks: res.stats.parks,
      triangles,
      bytes: glb.length,
    });
    totBuildings += res.stats.buildings;
    totRoads += res.stats.roads;
    totWater += res.stats.water;
    totParks += res.stats.parks;
    totTriangles += triangles;
    totBytes += glb.length;
    totSkipped += res.stats.skippedSmall;
    console.log(
      `tile r${t.r}c${t.c}: ${res.stats.buildings} buildings, ${triangles} tris, ` +
        `${(glb.length / 1e6).toFixed(1)} MB ` +
        `[roads ${res.stats.roads}, water ${res.stats.water}, parks ${res.stats.parks}; ` +
        `skipped: tiny ${res.stats.skippedSmall}, outside ${res.stats.skippedOutside}, ` +
        `other-tile ${res.stats.skippedNotOwned}, dup ${res.stats.skippedDup}]`,
    );
    totOutside += res.stats.skippedOutside;
  }

  // ---- ground plane (one big quad, faded by fog in the viewer) -------------
  const ground = new MeshBuilder();
  const S = 200_000; // 200 km half-size
  ground.quad(
    [-S, 0, -S], [-S, 0, S], [S, 0, S], [S, 0, -S],
    0, 1, 0, GROUND_COLOR,
  );
  const groundGlb = writeGlb([ground.build('ground')], 'ground');
  writeFileSync(path.join(DIST, 'base.glb'), groundGlb);
  totBytes += groundGlb.length;

  const manifest = {
    version: 1,
    generated: new Date().toISOString(),
    units: 'meters',
    projection: {
      type: 'equirectangular',
      lat0,
      lon0,
      axes: 'x=east, y=up, z=south',
    },
    attribution:
      '© OpenStreetMap contributors — Open Database License 1.0 — https://www.openstreetmap.org/copyright',
    bbox,
    boundary: {
      filtered: CONFIG.boundaryFilter,
      contextRadiusM: CONFIG.contextRadiusM,
      note: CONFIG.boundaryFilter
        ? 'features restricted to the City of Chicago boundary plus a context ring'
        : 'full fetch-bbox extent (includes neighboring suburbs)',
    },
    files: { ground: 'base.glb', tiles: 'tiles/tile_r{row}c{col}.glb' },
    tiles: manifestTiles,
    totals: {
      buildings: totBuildings,
      roads: totRoads,
      waterFeatures: totWater,
      parkFeatures: totParks,
      skippedTinyBuildings: totSkipped,
      triangles: totTriangles,
      bytes: totBytes,
      glbFiles: manifestTiles.length + 1,
    },
    config: CONFIG,
  };
  writeFileSync(path.join(DIST, 'manifest.json'), JSON.stringify(manifest, null, 2));

  console.log('\n=== build summary ===');
  console.log(`buildings:      ${totBuildings.toLocaleString()} (skipped ${totSkipped.toLocaleString()} tiny, ${totOutside.toLocaleString()} outside boundary)`);
  console.log(`roads:          ${totRoads.toLocaleString()}`);
  console.log(`water features: ${totWater}`);
  console.log(`park features:  ${totParks}`);
  console.log(`triangles:      ${totTriangles.toLocaleString()}`);
  console.log(`GLB bytes:      ${(totBytes / 1e6).toFixed(1)} MB across ${manifestTiles.length + 1} files`);
  console.log(`manifest:       dist/manifest.json`);
}

main();