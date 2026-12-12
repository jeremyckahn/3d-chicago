// boundary.ts — rasterized point-in-boundary mask with context-ring dilation.
// Even-odd scanline fill handles polygons-with-holes automatically (e.g. the
// Norridge exclusion in the City of Chicago boundary).

export class BoundaryMask {
  private mask!: Uint8Array;
  private cols = 0;
  private rows = 0;
  private x0 = 0;
  private z0 = 0;
  private cell = 1;

  constructor(
    rings: [number, number][][][], // projected rings: [polygon][ring][point(x,z)]
    extent: { minX: number; maxX: number; minZ: number; maxZ: number },
    cellM: number,
    contextCells: number,
  ) {
    const { minX, maxX, minZ, maxZ } = extent;
    this.cols = Math.max(1, Math.ceil((maxX - minX) / cellM));
    this.rows = Math.max(1, Math.ceil((maxZ - minZ) / cellM));
    this.x0 = minX;
    this.z0 = minZ;
    this.cell = cellM;

    // Flatten all ring edges once.
    const edges: { x1: number; z1: number; x2: number; z2: number }[] = [];
    for (const poly of rings) {
      for (const ring of poly) {
        for (let i = 0; i < ring.length - 1; i++) {
          edges.push({ x1: ring[i][0], z1: ring[i][1], x2: ring[i + 1][0], z2: ring[i + 1][1] });
        }
      }
    }

    // Scanline fill: per grid row, find edge crossings, mark even-odd intervals.
    const mask = new Uint8Array(this.rows * this.cols);
    const xs: number[] = [];
    for (let r = 0; r < this.rows; r++) {
      const z = minZ + (r + 0.5) * cellM;
      xs.length = 0;
      for (const e of edges) {
        if (e.z1 > z !== e.z2 > z) {
          xs.push(e.x1 + ((z - e.z1) * (e.x2 - e.x1)) / (e.z2 - e.z1));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        const c0 = Math.max(0, Math.ceil((xs[i] - minX) / cellM - 0.5));
        const c1 = Math.min(this.cols - 1, Math.floor((xs[i + 1] - minX) / cellM - 0.5));
        for (let c = c0; c <= c1; c++) mask[r * this.cols + c] = 1;
      }
    }

    // Dilate by contextCells so a fringe just outside the boundary is kept.
    if (contextCells > 0) {
      const out = new Uint8Array(mask);
      for (let r = 0; r < this.rows; r++) {
        for (let c = 0; c < this.cols; c++) {
          if (mask[r * this.cols + c]) continue;
          let hit = false;
          for (let dr = -contextCells; dr <= contextCells && !hit; dr++) {
            const rr = r + dr;
            if (rr < 0 || rr >= this.rows) continue;
            for (let dc = -contextCells; dc <= contextCells; dc++) {
              const cc = c + dc;
              if (cc < 0 || cc >= this.cols) continue;
              if (mask[rr * this.cols + cc]) {
                hit = true;
                break;
              }
            }
          }
          if (hit) out[r * this.cols + c] = 1;
        }
      }
      this.mask = out;
    } else {
      this.mask = mask;
    }
  }

  /** Is a projected (x, z) point inside the mask (boundary or context ring)? */
  keep(x: number, z: number): boolean {
    const c = Math.floor((x - this.x0) / this.cell);
    const r = Math.floor((z - this.z0) / this.cell);
    if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) return false;
    return this.mask[r * this.cols + c] === 1;
  }

  /** Fraction of mask cells kept (for logging). */
  coverage(): number {
    let n = 0;
    for (let i = 0; i < this.mask.length; i++) n += this.mask[i];
    return n / this.mask.length;
  }
}