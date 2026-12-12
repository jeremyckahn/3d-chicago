// gltf.ts — minimal, dependency-free GLB (glTF 2.0 binary) writer.
// Writes one mesh per tile with up to two primitives: opaque city geometry and
// translucent water. Colors are per-vertex (COLOR_0, ubyte normalized RGBA).

export interface PrimInput {
  name: string;
  positions: Float32Array; // xyz, right-handed, y-up, meters
  normals?: Float32Array; // xyz
  colors?: Uint8Array; // rgba, 0-255
  material?: number; // 0 = opaque, 1 = water
}

const GLB_MAGIC = 0x46546c67; // 'glTF'
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const MATERIALS = [
  {
    name: 'city',
    pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0.0, roughnessFactor: 0.92 },
    doubleSided: false,
  },
  {
    name: 'water',
    pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0.05, roughnessFactor: 0.28 },
    alphaMode: 'BLEND',
    doubleSided: true,
  },
];

export function writeGlb(prims: PrimInput[], meshName = 'city'): Buffer {
  const valid = prims.filter((p) => p.positions.length > 0);
  if (valid.length === 0) {
    throw new Error('writeGlb: no geometry to write');
  }

  // ---- pack binary buffer -------------------------------------------------
  const chunks: Buffer[] = [];
  let offset = 0;
  const pushAligned = (buf: Buffer): number => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad));
      offset += pad;
    }
    const viewStart = offset;
    chunks.push(buf);
    offset += buf.length;
    return viewStart;
  };

  interface PrimGltf {
    attributes: Record<string, number>; // attribute name -> accessor index
    material: number;
  }
  const primGlTFs: PrimGltf[] = [];
  const accessors: unknown[] = [];
  const bufferViews: unknown[] = [];

  for (const prim of valid) {
    const vcount = prim.positions.length / 3;
    const attributes: Record<string, number> = {};

    // POSITION (float32 vec3, with min/max as required by spec)
    {
      const buf = Buffer.from(prim.positions.buffer, prim.positions.byteOffset, prim.positions.byteLength);
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < prim.positions.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          const v = prim.positions[i + k];
          if (v < min[k]) min[k] = v;
          if (v > max[k]) max[k] = v;
        }
      }
      const bv = bufferViews.length;
      bufferViews.push({ buffer: 0, byteOffset: pushAligned(buf), byteLength: buf.length, target: 34962 });
      accessors.push({
        bufferView: bv,
        componentType: 5126,
        count: vcount,
        type: 'VEC3',
        min,
        max,
      });
      attributes.POSITION = accessors.length - 1;
    }

    // NORMAL (float32 vec3)
    if (prim.normals && prim.normals.length === prim.positions.length) {
      const buf = Buffer.from(prim.normals.buffer, prim.normals.byteOffset, prim.normals.byteLength);
      const bv = bufferViews.length;
      bufferViews.push({ buffer: 0, byteOffset: pushAligned(buf), byteLength: buf.length, target: 34962 });
      accessors.push({ bufferView: bv, componentType: 5126, count: vcount, type: 'VEC3' });
      attributes.NORMAL = accessors.length - 1;
    }

    // COLOR_0 (ubyte normalized vec4)
    if (prim.colors && prim.colors.length === vcount * 4) {
      const buf = Buffer.from(prim.colors.buffer, prim.colors.byteOffset, prim.colors.byteLength);
      const bv = bufferViews.length;
      bufferViews.push({ buffer: 0, byteOffset: pushAligned(buf), byteLength: buf.length, target: 34962 });
      accessors.push({
        bufferView: bv,
        componentType: 5121,
        count: vcount,
        type: 'VEC4',
        normalized: true,
      });
      attributes.COLOR_0 = accessors.length - 1;
    }

    primGlTFs.push({ attributes, material: prim.material ?? 0 });
  }

  const binChunk = Buffer.concat(chunks);

  // ---- assemble glTF JSON -------------------------------------------------
  const gltf = {
    asset: {
      version: '2.0',
      generator: 'chicago3d 0.1 (OpenStreetMap data, ODbL)',
      copyright: '© OpenStreetMap contributors — https://www.openstreetmap.org/copyright',
    },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: meshName }],
    meshes: [{ name: meshName, primitives: primGlTFs }],
    materials: MATERIALS,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binChunk.length }],
  };

  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  if (jsonPad > 0) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = (4 - (binChunk.length % 4)) % 4;
  const binPadded = binPad > 0 ? Buffer.concat([binChunk, Buffer.alloc(binPad, 0x00)]) : binChunk;

  const totalLength = 12 + 8 + jsonBuf.length + 8 + binPadded.length;
  const out = Buffer.alloc(totalLength);
  let o = 0;
  out.writeUInt32LE(GLB_MAGIC, o);
  o += 4;
  out.writeUInt32LE(2, o);
  o += 4;
  out.writeUInt32LE(totalLength, o);
  o += 4;
  out.writeUInt32LE(jsonBuf.length, o);
  o += 4;
  out.writeUInt32LE(CHUNK_JSON, o);
  o += 4;
  jsonBuf.copy(out, o);
  o += jsonBuf.length;
  out.writeUInt32LE(binPadded.length, o);
  o += 4;
  out.writeUInt32LE(CHUNK_BIN, o);
  o += 4;
  binPadded.copy(out, o);
  return out;
}