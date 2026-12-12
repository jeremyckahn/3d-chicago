// fetch.ts — pull OpenStreetMap data for Chicago from the Overpass API.
// Downloads are cached to data/raw/*.geojson and resumable (re-runs skip cached tiles).
// Usage: npx tsx src/fetch.ts

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RAW = path.join(ROOT, 'data', 'raw');

const GRID = 4; // 4x4 tile grid over the city extent
const EAST_EXTENT = 0.045; // extra degrees east (into Lake Michigan) so lake polygons are captured
const UA = 'chicago3d/0.1 (OSM-derived game city build; personal project)';
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

interface Tile {
  r: number;
  c: number;
  s: number;
  w: number;
  n: number;
  e: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function log(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  appendFileSync(path.join(RAW, 'fetch.log'), line + '\n');
}

/** Overpass QL filter body for each category, given a "s,w,n,e" bbox string. */
const QUERIES: Record<string, (b: string) => string> = {
  buildings: (b) =>
    `[out:json][timeout:300];(way["building"](${b});relation["building"](${b}););out geom;`,
  roads: (b) =>
    `[out:json][timeout:300];way["highway"~"^(motorway|trunk|primary|secondary|tertiary)$"](${b});out geom;`,
  water: (b) =>
    `[out:json][timeout:300];(way["natural"="water"](${b});relation["natural"="water"](${b});way["waterway"~"^(river|canal|stream|drain)$"](${b}););out geom;`,
  parks: (b) =>
    `[out:json][timeout:300];(way["leisure"~"^(park|garden|nature_reserve)$"](${b});relation["leisure"~"^(park|garden|nature_reserve)$"](${b});way["natural"="wood"](${b});relation["natural"="wood"](${b}););out geom;`,
};

function computeFetchBbox(): { s: number; w: number; n: number; e: number } {
  const boundaryPath = path.join(RAW, 'chicago-boundary.json');
  if (!existsSync(boundaryPath)) {
    throw new Error(
      `Missing ${boundaryPath}. Fetch it with:\n` +
        `curl -A 'chicago3d/0.1' 'https://nominatim.openstreetmap.org/search?q=City%20of%20Chicago&format=geojson&limit=1&polygon_geojson=1' -o ${boundaryPath}`
    );
  }
  const gj = JSON.parse(readFileSync(boundaryPath, 'utf8'));
  let s = 90;
  let w = 180;
  let n = -90;
  let e = -180;
  const walk = (coords: unknown): void => {
    for (const item of coords as unknown[]) {
      if (typeof (item as number[])[0] === 'number') {
        const [lon, lat] = item as number[];
        s = Math.min(s, lat);
        n = Math.max(n, lat);
        w = Math.min(w, lon);
        e = Math.max(e, lon);
      } else {
        walk(item);
      }
    }
  };
  walk(gj.features[0].geometry.coordinates);
  return { s, w, n, e: e + EAST_EXTENT };
}

function isParsableOsmJson(file: string): boolean {
  try {
    const d = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(d.elements);
  } catch {
    return false;
  }
}

async function overpassQuery(ql: string, tag: string): Promise<string> {
  let lastErr: unknown;
  for (const ep of ENDPOINTS) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(ep, {
          method: 'POST',
          headers: {
            'User-Agent': UA,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'data=' + encodeURIComponent(ql),
          signal: AbortSignal.timeout(330_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
        const text = await res.text();
        const parsed = JSON.parse(text); // sanity check: must be valid JSON
        if (!parsed.features && !parsed.elements) throw new Error('response has no features/elements');
        return text;
      } catch (err) {
        lastErr = err;
        log(`  retry ${attempt + 1}/3 for ${tag} via ${new URL(ep).host}: ${String(err).slice(0, 160)}`);
        await sleep(15000 * (attempt + 1));
      }
    }
  }
  throw new Error(`Overpass query failed for ${tag}: ${String(lastErr)}`);
}

async function main(): Promise<void> {
  mkdirSync(RAW, { recursive: true });
  const bbox = computeFetchBbox();
  log(`fetch bbox: s=${bbox.s.toFixed(4)} w=${bbox.w.toFixed(4)} n=${bbox.n.toFixed(4)} e=${bbox.e.toFixed(4)} (grid ${GRID}x${GRID})`);

  const dLat = (bbox.n - bbox.s) / GRID;
  const dLon = (bbox.e - bbox.w) / GRID;
  const tiles: Tile[] = [];
  for (let r = 0; r < GRID; r++) {
    for (let c = 0; c < GRID; c++) {
      tiles.push({
        r,
        c,
        s: bbox.s + r * dLat,
        n: bbox.s + (r + 1) * dLat,
        w: bbox.w + c * dLon,
        e: bbox.w + (c + 1) * dLon,
      });
    }
  }
  writeFileSync(path.join(RAW, 'tiles.json'), JSON.stringify({ bbox, grid: GRID, tiles }, null, 2));

  let fetched = 0;
  let cached = 0;
  for (const cat of Object.keys(QUERIES)) {
    for (const t of tiles) {
      const out = path.join(RAW, `${cat}_r${t.r}_c${t.c}.osm.json`);
      if (existsSync(out) && isParsableOsmJson(out)) {
        cached++;
        continue;
      }
      const b = `${t.s.toFixed(6)},${t.w.toFixed(6)},${t.n.toFixed(6)},${t.e.toFixed(6)}`;
      log(`querying ${cat} r${t.r}c${t.c} ...`);
      const text = await overpassQuery(QUERIES[cat](b), `${cat} r${t.r}c${t.c}`);
      writeFileSync(out, text);
      fetched++;
      log(`  saved ${path.basename(out)} (${(text.length / 1e6).toFixed(1)} MB)`);
      await sleep(2000); // be polite to the public server
    }
  }
  log(`fetch complete: ${fetched} fetched, ${cached} already cached`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});