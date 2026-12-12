// verify-glb.mjs — structural checks on generated GLB tiles (no rendering).
// Usage: node scripts/verify-glb.mjs dist/tiles/tile_r0c0.glb [expected-bbox-json]
import { readFileSync } from 'node:fs';

function parseGlb(file) {
  const buf = readFileSync(file);
  const magic = buf.readUInt32LE(0);
  if (magic !== 0x46546c67) throw new Error('not a GLB');
  const version = buf.readUInt32LE(4);
  const length = buf.readUInt32LE(8);
  if (version !== 2) throw new Error('bad version ' + version);
  if (length !== buf.length) throw new Error(`length mismatch: header ${length} vs file ${buf.length}`);
  let o = 12;
  const chunks = [];
  while (o < buf.length) {
    const clen = buf.readUInt32LE(o);
    const ctype = buf.readUInt32LE(o + 4);
    chunks.push({ type: ctype, data: buf.subarray(o + 8, o + 8 + clen) });
    o += 8 + clen;
  }
  const json = JSON.parse(chunks[0].data.toString('utf8'));
  const bin = chunks[1]?.data;
  return { json, bin, buf };
}

const file = process.argv[2];
const { json, bin, buf } = parseGlb(file);
console.log(`== ${file} ==`);
console.log(`meshes: ${json.meshes.length}, primitives: ${json.meshes[0].primitives.length}, materials: ${json.materials.map((m) => m.name).join(', ')}`);

for (const [pi, prim] of json.meshes[0].primitives.entries()) {
  const posAcc = json.accessors[prim.attributes.POSITION];
  const colAcc = prim.attributes.COLOR_0 !== undefined ? json.accessors[prim.attributes.COLOR_0] : null;
  const posView = json.bufferViews[posAcc.bufferView];
  const pos = new Float32Array(bin.buffer, bin.byteOffset + posView.byteOffset, posAcc.count * 3);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  let nanCount = 0;
  const sampleN = Math.min(pos.length, 300000);
  for (let i = 0; i < sampleN; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) { nanCount++; continue; }
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  console.log(`prim ${pi}: ${posAcc.count.toLocaleString()} verts (${(posAcc.count / 3 / 1000).toFixed(0)}k tris)`);
  console.log(`  bounds x:[${minX.toFixed(0)}, ${maxX.toFixed(0)}] y:[${minY.toFixed(1)}, ${maxY.toFixed(1)}] z:[${minZ.toFixed(0)}, ${maxZ.toFixed(0)}] m`);
  console.log(`  NaN verts in sample: ${nanCount}`);
  if (posAcc.min && posAcc.max) {
    console.log(`  accessor min/max match sample: ${Math.abs(posAcc.min[1] - minY) < 1 && Math.abs(posAcc.max[1] - maxY) < 1 ? 'yes' : 'CHECK'}`);
  }
  // triangle-normal sanity: sample up to 20k triangles, report normal.y distribution
  const nyPos = { up: 0, down: 0, side: 0 };
  const triCount = Math.min(posAcc.count / 3, 20000);
  for (let t = 0; t < triCount; t++) {
    const i0 = t * 9, i1 = t * 9 + 3, i2 = t * 9 + 6;
    const ax = pos[i0], ay = pos[i0 + 1], az = pos[i0 + 2];
    const bx = pos[i1], by = pos[i1 + 1], bz = pos[i1 + 2];
    const cx = pos[i2], cy = pos[i2 + 1], cz = pos[i2 + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, nyy = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, nyy, nz) || 1;
    const ny = nyy / len;
    if (ny > 0.7) nyPos.up++;
    else if (ny < -0.7) nyPos.down++;
    else nyPos.side++;
  }
  const pct = (n) => ((n / triCount) * 100).toFixed(1) + '%';
  console.log(`  sampled tri normals: up ${pct(nyPos.up)}, down ${pct(nyPos.down)}, side ${pct(nyPos.side)}`);
  if (nyPos.down / triCount > 0.02) console.log('  WARNING: many downward normals — possible inverted winding (roofs should face up)');
  if (colAcc) console.log(`  colors: ${colAcc.count.toLocaleString()} verts, componentType ${colAcc.componentType}${colAcc.normalized ? ' normalized' : ''}`);
  else console.log('  colors: MISSING');
}
console.log('OK');