# 3D Chicago — from OpenStreetMap

A game-ready 3D model of the City of Chicago, extruded from [OpenStreetMap](https://www.openstreetmap.org)
building footprints, with roads, water (Lake Michigan, the Chicago River, harbors), and parks.
~900k buildings streamed as 14 GLB tiles + a manifest (~660 MB, 13.7 M triangles).

![preview](docs/preview.png)

## Quick start (web viewer)

```bash
npm install
npm run fetch   # download OSM data (cached in data/raw/, resumable)
npm run build   # emit dist/*.glb + dist/manifest.json
npm run serve   # http://localhost:8347/viewer/
```

The viewer streams tiles nearest downtown first, with orbit controls and a fly mode
(**F** toggles fly: WASD move, Q/E down/up, Shift boost, drag to look; **R** resets the view).

By default it loads only the **6 tiles nearest downtown (~360 MB)** so a first visit
doesn't pull the whole ~660 MB city — a **Load full city** button streams the rest on
demand. Override with `?tiles=N` (any count) or `?tiles=all`.

## What you get

| Path | Contents |
| --- | --- |
| `dist/base.glb` | ground plane (single quad, 200 km) |
| `dist/tiles/tile_r{row}c{col}.glb` | 4×4 grid of city tiles, each with opaque + water primitives |
| `dist/manifest.json` | tile bounds (lat/lon), per-tile stats, totals, projection info, config |

- **Units:** meters, right-handed, **y-up**. `x` = east, `z` = south (glTF standard).
- **Projection:** equirectangular anchored at the extent center (`projection.lat0/lon0` in the
  manifest). Fine for a ~40 km city; reproject in-engine if you need geospatial accuracy.
- **Colors:** per-vertex (`COLOR_0`, ubyte RGBA). Buildings get a seeded palette variation;
  roofs are darker than walls. Roads are class-colored ribbons; water is a translucent blue.
- **Normals are intentionally omitted** from the GLB — geometry is flat-shaded and consumers
  derive normals from winding order (standard glTF practice; GLTFast, Godot, and Blender all
  do this). The web viewer calls `computeVertexNormals()` after load.
- **Heights:** `building:height` / `height` tags → `building:levels` × 3.2 m → type-based
  estimate (house 7 m, apartment 13 m, …) → 8 m default. Chicago is flat, so no terrain relief.

## Importing into a game engine

### Unity
Use [GLTFast](https://github.com/atteneder/glTFast) (Package Manager → add from git URL).
Import `base.glb` and each tile; or instantiate tiles at runtime from `manifest.json` bounds.
Enable *Recalculate Normals* if your pipeline expects them (they're derived from winding anyway).

### Godot 4
The built-in glTF importer handles `.glb` directly — drag files into the project, or load at
runtime. Normals are generated on import. For a big city, consider keeping tiles as separate
`ArrayMesh`/node instances and culling by distance.

### Unreal Engine 5
No native glTF import: open the GLBs in [Blender](https://www.blender.org)
(*File → Import → glTF 2.0*), then export FBX (or use a glTF plugin such as
[RenderHeads](https://www.renderheads.com/product/gltf-importer-for-unreal-engine/)).
Merge tiles or keep them as separate static meshes with HLOD.

### Performance notes
- Full city ≈ 13.7 M triangles across 15 files (~660 MB). Engines with LOD/HLOD (Unity
  ProBuilder+OC, UE HLOD, Godot LOD) handle this well; the included web viewer streams
  tiles and frustum-culls per tile.
- Render large scenes with a **logarithmic depth buffer** (three.js:
  `logarithmicDepthBuffer: true`) — the ground/water/road layers sit centimeters apart,
  and a standard depth buffer (near=2, far=160000) loses that precision at distance,
  making roads/water vanish a few km out.
- Buildings are single extrusions (no interiors, no windows). For close-up gameplay you may
  want to swap in detailed models for landmark buildings — footprints/positions come from
  `data/raw/` and the manifest.

## Pipeline

```
src/fetch.ts     Overpass API → data/raw/*.osm.json   (4×4 tiles × buildings/roads/water/parks)
src/geo.ts       projection, ring winding, Douglas–Peucker simplification, seeded RNG
src/process.ts   GeoJSON → triangles (earcut roofs, extruded walls, road ribbons)
src/gltf.ts      dependency-free GLB 2.0 writer
src/build.ts     orchestration → dist/*.glb + manifest.json
scripts/verify-glb.mjs   structural checks (bounds, NaNs, winding sanity)
```

Tune in `src/process.ts` → `CONFIG`:

| Key | Default | Meaning |
| --- | --- | --- |
| `minBuildingArea` | 15 m² | skip sheds/tiny garages |
| `simplifyTol` | 0.5 m | footprint simplification (higher = smaller files) |
| `floorHeight` | 3.2 m | meters per `building:levels` |
| `defaultHeight` | 8 m | untagged buildings |
| `boundaryFilter` | true | restrict output to the city boundary (+ context ring) |
| `contextRadiusM` | 800 m | fringe of neighboring area kept outside the boundary |
| `maskCellM` | 150 m | boundary mask raster resolution |

### City boundary filtering

The fetch extent is a rectangle, but the City of Chicago is not — its corners include
suburbs (Skokie, Cicero, Berwyn, the O'Hare area, …). With `boundaryFilter: true` the
build rasterizes the OSM administrative boundary (holes included — e.g. the Norridge
exclusion) and keeps only features inside it, plus an 800 m context ring so the city
doesn't end in a cliff. Side effects of the context ring: O'Hare's edge and the
Norridge enclave are kept as context (Norridge is surrounded by the city, and the ring
prevents an 8 km² building-less hole). Set `boundaryFilter: false` for the raw
rectangle extent.

Tile grid size: `GRID` in `src/fetch.ts` (re-fetch required after changing).

### Other cities
1. Fetch a boundary polygon from Nominatim into `data/raw/chicago-boundary.json`
   (see the error message in `fetch.ts` for the exact curl).
2. Adjust `EAST_EXTENT`/bbox logic if the city isn't waterfront.
3. `npm run fetch && npm run build`.

## Deploying (Vercel)

The built tiles (~630 MB) can't live in git, so deploys go through the CLI — the
GitHub repo connection is intentionally **not** used (a git-triggered deploy would
ship the site without `dist/`):

```bash
vercel deploy --prod --yes --archive=tgz
```

`vercel.json` no-ops the build/install steps and serves the repo root, so
`/viewer/` and `/dist/` resolve as-is; `/` redirects to `/viewer/`.

## Data & license

Map data © [OpenStreetMap](https://www.openstreetmap.org/contributors) contributors,
licensed [ODbL 1.0](https://www.openstreetmap.org/copyright). **Attribution is required**
when using or distributing this geometry (the viewer shows it; keep it in your game's credits).
Building heights are a mix of OSM tags and estimates — treat them as approximate.