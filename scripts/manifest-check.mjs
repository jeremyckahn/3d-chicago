import { readFileSync } from 'node:fs';
const m = JSON.parse(readFileSync('dist/manifest.json', 'utf8'));
const t = m.totals;
console.log('buildings:', t.buildings, '| roads:', t.roads, '| water:', t.waterFeatures, '| parks:', t.parkFeatures);
console.log('triangles:', t.triangles, '| MB:', (t.bytes / 1e6).toFixed(1), '| files:', t.glbFiles);
const w = m.tiles.filter((x) => x.water > 0).map((x) => `r${x.row}c${x.col}:${x.water}`);
console.log('tiles with water:', w.join(' '));
const pk = m.tiles.filter((x) => x.parks > 0).length;
console.log('tiles with parks:', pk);