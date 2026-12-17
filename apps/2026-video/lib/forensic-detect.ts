/**
 * Reading the invisible mark (lib/forensic-mark.ts) back out of a leaked
 * copy: the numeric half of the detector, pure (no I/O) and unit-tested.
 * worker/forensic.ts feeds it decoded frames; docs/design.md ("Invisible
 * mark") explains the method and its limits.
 *
 * 1. Time: tiny frames of the leak and of the stored original give a few
 *    numbers each (block means); their cross-correlation over time finds
 *    where the leak sits in the video (FFT), then each ~10 s window is
 *    refined on its own. Robust to scaling, cropping and frame rate.
 * 2. Space: a homography from the original's picture to the leak's
 *    (cropped, scaled, or filmed at an angle) is fitted to matched frames
 *    by Levenberg–Marquardt on normalized brightness, coarse to fine.
 * 3. Mark: each matched leak frame, warped back onto the original, is
 *    fitted as  cubic(original brightness) + Σ m_j·pattern_j  with outliers
 *    (covered text, burned-in captions) dropped; the m_j, weighted by the
 *    piece's fade, add up per stored piece.
 * 4. Scores: for a candidate code, z = Σ chip·y / √Σ y². With no mark of
 *    that code the chips are random signs independent of y, so z is at most
 *    as spread as a standard normal: P(z ≥ s) ≤ exp(−s²/2) (Hoeffding),
 *    whatever the footage. That bound, times the number of candidates, is
 *    the chance of a wrong match reported as the confidence.
 */

import {
  basisAt,
  CODED_BITS,
  decodePayload,
  envelope,
  lumaWeight,
  type MarkWindow,
  pieceChips,
  slotBit,
  SLOTS,
} from "./forensic-mark.ts";

/* ─────────────────────────── images ─────────────────────────── */

export type Gray = { width: number; height: number; data: Float32Array };

export function grayFrom(
  width: number,
  height: number,
  bytes: Uint8Array,
): Gray {
  if (bytes.length < width * height) throw new Error("short frame");
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = bytes[i];
  return { width, height, data };
}

/** Gaussian blur (separable, edges clamped). */
export function blur(img: Gray, sigma: number): Gray {
  if (!(sigma > 0)) return img;
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const k = Math.exp((-i * i) / (2 * sigma * sigma));
    kernel[i + radius] = k;
    sum += k;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
  const { width: w, height: h } = img;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -radius; i <= radius; i++) {
        const xx = Math.min(w - 1, Math.max(0, x + i));
        acc += kernel[i + radius] * img.data[y * w + xx];
      }
      tmp[y * w + x] = acc;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -radius; i <= radius; i++) {
        const yy = Math.min(h - 1, Math.max(0, y + i));
        acc += kernel[i + radius] * tmp[yy * w + x];
      }
      out[y * w + x] = acc;
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * Bilinear sample at a point in normalized picture coordinates (0..1 across
 * the whole picture, pixel centers at (i + 0.5) / size); NaN outside.
 */
export function sampleAt(img: Gray, u: number, v: number): number {
  const x = u * img.width - 0.5;
  const y = v * img.height - 0.5;
  if (!(x >= 0 && y >= 0 && x <= img.width - 1 && y <= img.height - 1)) {
    return NaN;
  }
  const x0 = Math.min(img.width - 2, Math.floor(x));
  const y0 = Math.min(img.height - 2, Math.floor(y));
  const fx = x - x0;
  const fy = y - y0;
  const w = img.width;
  const d = img.data;
  const i = y0 * w + x0;
  if (img.width < 2 || img.height < 2) return d[0];
  return (
    d[i] * (1 - fx) * (1 - fy) +
    d[i + 1] * fx * (1 - fy) +
    d[i + w] * (1 - fx) * fy +
    d[i + w + 1] * fx * fy
  );
}

/* ─────────────────────────── geometry ─────────────────────────── */

/**
 * A homography from the original picture to the leaked one, in normalized
 * coordinates centered on the picture: all zeros maps the whole original
 * onto the whole leaked frame.
 */
export type Warp = number[];

export const IDENTITY: Warp = [0, 0, 0, 0, 0, 0, 0, 0];

export function warpPoint(p: Warp, u: number, v: number): [number, number] {
  const a = u - 0.5;
  const b = v - 0.5;
  const d = 1 + p[6] * a + p[7] * b;
  const x = ((1 + p[0]) * a + p[1] * b + p[2]) / d;
  const y = (p[3] * a + (1 + p[4]) * b + p[5]) / d;
  return [x + 0.5, y + 0.5];
}

/** Matched frames: the original's and the leak's, already blurred alike. */
export type FramePair = { original: Gray; leak: Gray };

/**
 * Residuals of one pair under a warp: both sides made zero-mean and unit-
 * variance over the points of the original that land inside the leaked
 * frame, scaled up so each pair weighs the same however much a crop cut
 * off. A warp keeping less than half the picture in frame is a misfit.
 */
function pairResiduals(
  pair: FramePair,
  p: Warp,
  step: number,
  out: number[],
): void {
  const o = pair.original;
  const ls: number[] = [];
  const os: number[] = [];
  for (let y = 0; y < o.height; y += step) {
    for (let x = 0; x < o.width; x += step) {
      const u = (x + 0.5) / o.width;
      const v = (y + 0.5) / o.height;
      const [lu, lv] = warpPoint(p, u, v);
      ls.push(sampleAt(pair.leak, lu, lv));
      os.push(o.data[y * o.width + x]);
    }
  }
  const valid = ls.map((l) => !Number.isNaN(l));
  const n = valid.filter(Boolean).length;
  if (n < ls.length / 2) {
    for (let i = 0; i < ls.length; i++) out.push(1.5);
    return;
  }
  const stats = (vals: number[]) => {
    let s = 0;
    let s2 = 0;
    vals.forEach((value, i) => {
      if (!valid[i]) return;
      s += value;
      s2 += value * value;
    });
    const mean = s / n;
    return { mean, sd: Math.sqrt(Math.max(1e-6, s2 / n - mean * mean)) };
  };
  const sl = stats(ls);
  const so = stats(os);
  const scale = Math.sqrt(ls.length / n);
  for (let i = 0; i < ls.length; i++) {
    out.push(
      valid[i]
        ? scale * ((ls[i] - sl.mean) / sl.sd - (os[i] - so.mean) / so.sd)
        : 0,
    );
  }
}

function residuals(pairs: FramePair[], p: Warp, step: number): number[] {
  const out: number[] = [];
  for (const pair of pairs) pairResiduals(pair, p, step, out);
  return out;
}

const sumSq = (r: number[]) => r.reduce((s, x) => s + x * x, 0);

/** Solve A x = b (n×n, row-major) by Gaussian elimination; null if singular. */
export function solve(a: number[][], b: number[]): number[] | null {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    }
    if (Math.abs(m[pivot][col]) < 1e-12) return null;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r][col] / m[col][col];
      if (f === 0) continue;
      for (let c = col; c <= n; c++) m[r][c] -= f * m[col][c];
    }
  }
  return m.map((row, i) => row[n] / row[i]);
}

/** Levenberg–Marquardt on the warp; returns the improved warp and its cost. */
function refineWarp(
  pairs: FramePair[],
  start: Warp,
  step: number,
  iterations: number,
  free: number,
): { p: Warp; cost: number } {
  let p = [...start];
  let r = residuals(pairs, p, step);
  let cost = sumSq(r) / r.length;
  let lambda = 1e-3;
  const h = 1e-3;
  for (let it = 0; it < iterations; it++) {
    const jac: number[][] = [];
    for (let k = 0; k < free; k++) {
      const q = [...p];
      q[k] += h;
      const rk = residuals(pairs, q, step);
      jac.push(rk.map((x, i) => (x - r[i]) / h));
    }
    const jtj = Array.from({ length: free }, () => new Array(free).fill(0));
    const jtr = new Array(free).fill(0);
    for (let a = 0; a < free; a++) {
      for (let b = a; b < free; b++) {
        let s = 0;
        const ja = jac[a];
        const jb = jac[b];
        for (let i = 0; i < r.length; i++) s += ja[i] * jb[i];
        jtj[a][b] = s;
        jtj[b][a] = s;
      }
      let s = 0;
      for (let i = 0; i < r.length; i++) s += jac[a][i] * r[i];
      jtr[a] = s;
    }
    let improved = false;
    for (let tries = 0; tries < 6 && !improved; tries++) {
      const damped = jtj.map((row, i) =>
        row.map((x, j) => (i === j ? x * (1 + lambda) + 1e-9 : x)),
      );
      const delta = solve(
        damped,
        jtr.map((x) => -x),
      );
      if (!delta) break;
      const q = [...p];
      for (let k = 0; k < free; k++) q[k] += delta[k];
      const rq = residuals(pairs, q, step);
      const cq = sumSq(rq) / rq.length;
      if (cq < cost) {
        p = q;
        r = rq;
        const gain = cost - cq;
        cost = cq;
        lambda = Math.max(1e-6, lambda / 3);
        improved = true;
        if (gain < 1e-6) it = iterations;
      } else {
        lambda *= 4;
      }
    }
    if (!improved) break;
  }
  return { p, cost };
}

/**
 * The warp from the original's picture to the leak's, fitted on matched
 * frame pairs: a coarse search over size and position (the original may be
 * cropped into, or shrunk inside, a filmed frame), then Levenberg–Marquardt
 * from the best starts, on progressively sharper copies. `blurFor(pair,
 * sigma)` gives a pair blurred by sigma original pixels.
 */
export function fitWarp(pairsAt: (sigma: number) => FramePair[]): {
  warp: Warp;
  cost: number;
} {
  const coarse = pairsAt(4);
  const starts: { p: Warp; cost: number }[] = [];
  for (const scale of [1, 1.12, 0.9, 0.8, 0.7, 0.6]) {
    for (const tx of [-0.08, 0, 0.08]) {
      for (const ty of [-0.08, 0, 0.08]) {
        const p = [scale - 1, 0, tx, 0, scale - 1, ty, 0, 0];
        const r = residuals(coarse, p, 2);
        starts.push({ p, cost: sumSq(r) / r.length });
      }
    }
  }
  starts.sort((a, b) => a.cost - b.cost);
  let best: { p: Warp; cost: number } | null = null;
  for (const s of starts.slice(0, 3)) {
    // Scale and shift first, then the full homography.
    let fit = refineWarp(
      coarse,
      [s.p[0], 0, s.p[2], 0, s.p[4], s.p[5], 0, 0],
      2,
      15,
      6,
    );
    fit = refineWarp(coarse, fit.p, 2, 15, 8);
    if (!best || fit.cost < best.cost) best = fit;
  }
  let p = best ? best.p : IDENTITY;
  let cost = best ? best.cost : Infinity;
  for (const sigma of [2, 1]) {
    const fit = refineWarp(pairsAt(sigma), p, 1, 20, 8);
    p = fit.p;
    cost = fit.cost;
  }
  return { warp: p, cost };
}

/* ─────────────────────────── the mark ─────────────────────────── */

/** The patterns on an original-sized grid, computed once per grid size. */
const basisCache = new Map<string, Float32Array[]>();

function basisGrid(width: number, height: number): Float32Array[] {
  const key = `${width}x${height}`;
  let grid = basisCache.get(key);
  if (!grid) {
    grid = [];
    for (let j = 0; j < SLOTS; j++) {
      const g = new Float32Array(width * height);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          g[y * width + x] = basisAt(j, (x + 0.5) / width, (y + 0.5) / height);
        }
      }
      grid.push(g);
    }
    basisCache.set(key, grid);
  }
  return grid;
}

const POLY = 4; // cubic in the original's brightness

/** One leaked frame warped onto the original's grid (NaN outside). */
function warpLeak(leak: Gray, warp: Warp, w: number, h: number): Float64Array {
  const l = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [u, v] = warpPoint(warp, (x + 0.5) / w, (y + 0.5) / h);
      l[y * w + x] = sampleAt(leak, u, v);
    }
  }
  return l;
}

type FrameFit = {
  /** Cubic, then pattern strengths (in the leak's levels). */
  coef: number[];
  /** Points kept (1) or dropped as outliers or outside (0). */
  used: Uint8Array;
};

/**
 * The fit behind measureFrame: leak ≈ cubic(original) + Σ m_j·pattern_j,
 * with points beyond 3 robust sigmas dropped (4 rounds). Null when too
 * little is usable or the fit explains too little.
 */
function fitFrame(
  original: Gray,
  l: Float64Array,
  strength: Float32Array,
): FrameFit | null {
  const { width: w, height: h } = original;
  const basis = basisGrid(w, h);
  const n = w * h;
  const k = POLY + SLOTS;
  const f = new Array(k).fill(0);
  const feature = (i: number) => {
    const o = original.data[i] / 255;
    f[0] = 1;
    f[1] = o;
    f[2] = o * o;
    f[3] = o * o * o;
    for (let j = 0; j < SLOTS; j++) f[POLY + j] = basis[j][i] * strength[i];
  };
  const predict = (coef: number[], i: number) => {
    feature(i);
    let fit = 0;
    for (let a = 0; a < k; a++) fit += f[a] * coef[a];
    return fit;
  };
  const used = new Uint8Array(n);
  for (let i = 0; i < n; i++) used[i] = Number.isNaN(l[i]) ? 0 : 1;
  let coef: number[] | null = null;
  for (let round = 0; round < 4; round++) {
    const ata = Array.from({ length: k }, () => new Array(k).fill(0));
    const atb = new Array(k).fill(0);
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (!used[i]) continue;
      count++;
      feature(i);
      for (let a = 0; a < k; a++) {
        atb[a] += f[a] * l[i];
        for (let b = a; b < k; b++) ata[a][b] += f[a] * f[b];
      }
    }
    if (count < n * 0.25) return null;
    for (let a = 0; a < k; a++) {
      for (let b = 0; b < a; b++) ata[a][b] = ata[b][a];
      ata[a][a] += 1e-6;
    }
    coef = solve(ata, atb);
    if (!coef) return null;
    // Drop the worst-fitting points: beyond 3 robust sigmas.
    const res = new Float64Array(n);
    const sizes: number[] = [];
    for (let i = 0; i < n; i++) {
      if (Number.isNaN(l[i])) continue;
      res[i] = l[i] - predict(coef, i);
      if (used[i]) sizes.push(Math.abs(res[i]));
    }
    sizes.sort((a, b) => a - b);
    const sigma = Math.max(0.5, 1.4826 * sizes[Math.floor(sizes.length / 2)]);
    for (let i = 0; i < n; i++) {
      used[i] = !Number.isNaN(l[i]) && Math.abs(res[i]) <= 3 * sigma ? 1 : 0;
    }
  }
  if (!coef) return null;
  // A frame that isn't the original's picture (a cut-in, a wrong match)
  // fits badly: the fit must explain most of it.
  let mean = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!used[i]) continue;
    mean += l[i];
    count++;
  }
  mean /= Math.max(1, count);
  let total = 0;
  let left = 0;
  for (let i = 0; i < n; i++) {
    if (!used[i]) continue;
    total += (l[i] - mean) ** 2;
    left += (l[i] - predict(coef, i)) ** 2;
  }
  if (count < n * 0.25 || !(total > 0) || left / total > 0.5) return null;
  return { coef, used };
}

/** The cubic's value at a point (the leak's brightness for the original's). */
function cubicAt(coef: number[], o: number): number {
  const x = o / 255;
  return coef[0] + coef[1] * x + coef[2] * x * x + coef[3] * x * x * x;
}

/** Per pixel, how strong the mark was made there (lumaWeight of its region). */
function strengthOf(n: number, regional?: Gray): Float32Array {
  const strength = new Float32Array(n).fill(1);
  if (regional) {
    for (let i = 0; i < n; i++) strength[i] = lumaWeight(regional.data[i]);
  }
  return strength;
}

/** A frame for measuring: original and leak blurred, the original's regions. */
export type MeasureInput = { original: Gray; leak: Gray; regional?: Gray };

/**
 * How a filmed screen's brightness is uneven: per point of the original's
 * grid, the leak shows gain × (what it should) + offset.
 */
export type Shading = { gain: Float32Array; offset: Float32Array };

/**
 * A camera filming a screen darkens its corners (vignetting, easily 50%)
 * and a screen is uneven itself (viewing angle): a fixed gain per point,
 * which multiplies the content and so lands on the patterns differently in
 * every scene, drowning the mark. It happens in linear light, before the
 * camera's tone curve, and a power-law curve keeps it a gain, so a gain
 * per point is the model: estimated over all frames at once (least squares
 * of the leak against each frame's own cubic fit), lightly smoothed, in a
 * few rounds each fitting what the last left. The mark's random signs
 * average out over many pieces, so it is only worth it then (the caller
 * decides). `offset` stays 0 here; it is part of the type for a richer
 * model.
 */
export function estimateShading(
  frames: MeasureInput[],
  warp: Warp,
): Shading | null {
  let total: Shading | null = null;
  for (let round = 0; round < SHADING_ROUNDS; round++) {
    const next = shadingRound(frames, warp, total);
    if (!next) return total;
    if (!total) {
      total = next;
    } else {
      // (l − a1)/g1 then (· − a2)/g2  =  (l − a1 − a2·g1) / (g1·g2)
      for (let i = 0; i < total.gain.length; i++) {
        total.offset[i] += next.offset[i] * total.gain[i];
        total.gain[i] *= next.gain[i];
      }
    }
  }
  return total;
}

const SHADING_ROUNDS = 3;

/** Undo a shading on warped leak samples, in place. */
function unshade(l: Float64Array, shading: Shading | null): void {
  if (!shading) return;
  for (let i = 0; i < l.length; i++) {
    l[i] = (l[i] - shading.offset[i]) / shading.gain[i];
  }
}

function shadingRound(
  frames: MeasureInput[],
  warp: Warp,
  known: Shading | null,
): Shading | null {
  if (frames.length === 0) return null;
  const { width: w, height: h } = frames[0].original;
  const n = w * h;
  const cross = new Float64Array(n);
  const square = new Float64Array(n);
  let used = 0;
  for (const frame of frames) {
    const l = warpLeak(frame.leak, warp, w, h);
    unshade(l, known);
    const fit = fitFrame(frame.original, l, strengthOf(n, frame.regional));
    if (!fit) continue;
    used++;
    for (let i = 0; i < n; i++) {
      if (!fit.used[i]) continue;
      const base = cubicAt(fit.coef, frame.original.data[i]);
      if (!(base > 8)) continue;
      cross[i] += base * l[i];
      square[i] += base * base;
    }
  }
  if (used < 10) return null;
  const gain = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    gain[i] = square[i] > 0 ? cross[i] / square[i] : 1;
  }
  const smooth = blur({ width: w, height: h, data: gain }, 1.5).data;
  for (let i = 0; i < n; i++) {
    if (!(smooth[i] > 0.1 && smooth[i] < 10)) return null;
  }
  return { gain: smooth, offset: new Float32Array(n) };
}

/**
 * The 8 pattern strengths in one leaked frame, in the original's luma
 * levels: the leak warped onto the original's grid (divided by the
 * shading, when known) and fitted as a cubic of the original's brightness
 * (camera gamma and exposure) plus the patterns, weighted where the mark
 * was weaker (lumaWeight of the original's regions), dropping points that
 * fit badly (anything drawn over the picture). Null when the frame is
 * unusable.
 */
export function measureFrame(
  input: MeasureInput,
  warp: Warp,
  shading?: Shading | null,
): number[] | null {
  const { original, leak, regional } = input;
  const { width: w, height: h } = original;
  const n = w * h;
  const l = warpLeak(leak, warp, w, h);
  unshade(l, shading ?? null);
  const fit = fitFrame(original, l, strengthOf(n, regional));
  if (!fit) return null;
  const { coef, used } = fit;
  // Express in the original's levels: divide by how steeply the leak's
  // brightness follows the original's (the cubic's mean slope).
  let slope = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!used[i]) continue;
    const o = original.data[i] / 255;
    slope += (coef[1] + 2 * coef[2] * o + 3 * coef[3] * o * o) / 255;
    count++;
  }
  slope /= Math.max(1, count);
  if (!(slope > 0.2 && slope < 5)) return null;
  return coef.slice(POLY).map((m) => m / slope);
}

/** One measured leaked frame, placed on the stored timeline. */
export type FrameMeasure = {
  /** Seconds into the leak. */
  leakTime: number;
  /** Where it is on the stored timeline. */
  time: number;
  m: number[];
};

/** What the leak shows of one stored piece. */
export type PieceMeasure = {
  piece: number;
  /** Σ fade × m over the piece's frames: the evidence for each pattern. */
  y: number[];
  /** Σ fade² (how much evidence there is). */
  weight: number;
  frames: number;
  /** First and last leak second of the piece. */
  leakFrom: number;
  leakTo: number;
};

/**
 * Adds frame measurements up per stored piece, weighting each by the
 * piece's fade at that moment (the pattern's strength then). With enough
 * pieces, a steady offset per pattern (vignetting, a camera's own
 * unevenness) is estimated over all frames and taken off first.
 */
export function collectPieces(
  frames: FrameMeasure[],
  windows: MarkWindow[],
): PieceMeasure[] {
  const sorted = [...windows].sort((a, b) => a.start - b.start);
  const find = (t: number) => {
    let lo = 0;
    let hi = sorted.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (sorted[mid].start <= t) lo = mid;
      else hi = mid - 1;
    }
    const w = sorted[lo];
    return w && t >= w.start && t < w.end ? w : null;
  };
  const placed = frames
    .map((f) => ({ f, w: find(f.time) }))
    .filter((x): x is { f: FrameMeasure; w: MarkWindow } => x.w !== null);
  const pieces = new Set(placed.map((x) => x.w.piece));
  const steady = new Array(SLOTS).fill(0);
  if (pieces.size >= 8) {
    for (const { f } of placed) {
      for (let j = 0; j < SLOTS; j++) steady[j] += f.m[j] / placed.length;
    }
  }
  const out = new Map<number, PieceMeasure>();
  for (const { f, w } of placed) {
    const e = envelope(f.time, w.start, w.end);
    let p = out.get(w.piece);
    if (!p) {
      p = {
        piece: w.piece,
        y: new Array(SLOTS).fill(0),
        weight: 0,
        frames: 0,
        leakFrom: f.leakTime,
        leakTo: f.leakTime,
      };
      out.set(w.piece, p);
    }
    for (let j = 0; j < SLOTS; j++) p.y[j] += e * (f.m[j] - steady[j]);
    p.weight += e * e;
    p.frames += 1;
    p.leakFrom = Math.min(p.leakFrom, f.leakTime);
    p.leakTo = Math.max(p.leakTo, f.leakTime);
  }
  return [...out.values()].sort((a, b) => a.leakFrom - b.leakFrom);
}

/** The secret signs per stored piece (forensic-mark.ts pieceSigns). */
export type SignsOf = (piece: number) => number[];

/**
 * P(Σ ε_i·w_i ≥ s) for independent fair signs ε_i, bounded from above:
 * exact up to 128 terms (the weights rounded onto a fine grid, the
 * rounding's worst case added to the margin), else Hoeffding's
 * exp(−s² / 2Σw²), which is also never exceeded.
 */
export function signTail(weights: number[], s: number): number {
  const ws = weights.map(Math.abs).filter((w) => w > 0);
  const total = ws.reduce((a, b) => a + b, 0);
  if (s <= 0) return 1;
  if (s > total) return 0;
  const squares = ws.reduce((a, w) => a + w * w, 0);
  const hoeffding = Math.exp((-s * s) / (2 * squares));
  if (ws.length > 128) return Math.min(1, hoeffding);
  const steps = 20_000;
  const delta = total / steps;
  const q = ws.map((w) => Math.round(w / delta));
  const span = q.reduce((a, b) => a + b, 0);
  // Rounding moves the sum by at most n·delta/2.
  const need = Math.ceil((s - (ws.length * delta) / 2) / delta);
  if (need <= -span) return 1;
  let dist = new Float64Array(2 * span + 1);
  dist[span] = 1;
  let reach = 0;
  for (const step of q) {
    const next = new Float64Array(2 * span + 1);
    for (let at = span - reach; at <= span + reach; at++) {
      const p = dist[at];
      if (p === 0) continue;
      next[at + step] += p / 2;
      next[at - step] += p / 2;
    }
    reach += step;
    dist = next;
  }
  let tail = 0;
  for (let at = Math.max(0, span + need); at <= 2 * span; at++)
    tail += dist[at];
  return Math.min(1, hoeffding, tail);
}

/** How a candidate fits the measured pattern strengths. */
export type Evidence = {
  /** Σ chip·y over √Σ (chip·y)²: about how many "sigmas"; at most √terms. */
  z: number;
  /** Chance a candidate without the mark fits this well (signTail). */
  p: number;
  /** Σ chip·y / Σ |chip·y|: 1 when every pattern has the expected sign. */
  agreement: number;
  terms: number;
};

/**
 * How well a candidate fits: `codedOf(piece)` lists the coded payloads
 * (forensic-mark.ts encodePayload) it may have received for that stored
 * piece: one for a single playback, several for a viewer whose cached
 * copies carried older codes (then their mean counts, scaled by √count).
 * A candidate with no mark in the leak has chips that are, for the leak,
 * random signs (the signs are secret per piece), hence `p`.
 */
export function evidenceFor(
  pieces: PieceMeasure[],
  signsOf: SignsOf,
  codedOf: (piece: number) => number[][],
): Evidence {
  const terms: number[] = [];
  let s = 0;
  for (const p of pieces) {
    const codes = codedOf(p.piece);
    if (codes.length === 0) continue;
    const signs = signsOf(p.piece);
    const sum = new Array(SLOTS).fill(0);
    for (const coded of codes) {
      const chips = pieceChips(signs, coded, p.piece);
      for (let j = 0; j < SLOTS; j++) sum[j] += chips[j];
    }
    for (let j = 0; j < SLOTS; j++) {
      const term = (sum[j] / Math.sqrt(codes.length)) * p.y[j];
      s += term;
      terms.push(term);
    }
  }
  const squares = terms.reduce((a, t) => a + t * t, 0);
  const absolute = terms.reduce((a, t) => a + Math.abs(t), 0);
  return {
    z: squares > 0 ? s / Math.sqrt(squares) : 0,
    p: signTail(terms, s),
    agreement: absolute > 0 ? s / absolute : 0,
    terms: terms.length,
  };
}

/** The chance of a wrong match among `candidates`, bounded. */
export function falseMatchBound(p: number, candidates: number): number {
  return Math.min(1, Math.max(1, candidates) * p);
}

/** A wrong match this unlikely or less is reported as "the one". */
export const MATCH_P = 1e-4;
/** Up to this, a candidate is worth mentioning ("possibly"). */
export const HINT_P = 1e-2;

/**
 * Seconds of leaked footage a candidate needed for a match (isMatch among
 * `candidates`), counting pieces in leak order; null if it never got there.
 */
export function footageNeeded(
  pieces: PieceMeasure[],
  signsOf: SignsOf,
  codedOf: (piece: number) => number[][],
  candidates: number,
  rivals: ((piece: number) => number[][])[] = [],
): number | null {
  if (pieces.length === 0) return null;
  const from = pieces[0].leakFrom;
  for (let n = 1; n <= pieces.length; n++) {
    const start = pieces.slice(0, n);
    const evidence = evidenceFor(start, signsOf, codedOf);
    if (!isMatch(evidence, candidates)) continue;
    const rival = closestRival(start, signsOf, codedOf, rivals, candidates);
    if (isNamed(evidence, candidates, rival.p)) {
      // To the end of the piece that tipped it, from the first one's start.
      return Math.max(0, pieces[n - 1].leakTo - from);
    }
  }
  return null;
}

export type Verdict = "match" | "possible" | "none" | "other-code";

/**
 * A match also needs this share of the patterns to agree. Codes are not
 * orthogonal: two random codes' coded bits differ in 48 of 96 on average
 * but in ≤ 32 for 1 pair in 600, and such a code fits a leak of the other
 * at about a third of its agreement, with a p that can look convincing on
 * a long clean leak. A true match measured 0.67 (filmed) to 0.98 (screen
 * recording); a weaker fit is only reported as "possible".
 */
export const MATCH_AGREEMENT = 0.5;

/**
 * Strong enough to name: falseMatch ≤ MATCH_P among `candidates` and at
 * least MATCH_AGREEMENT of the patterns agreeing.
 */
export function isMatch(evidence: Evidence, candidates: number): boolean {
  return (
    falseMatchBound(evidence.p, candidates) <= MATCH_P &&
    evidence.agreement >= MATCH_AGREEMENT
  );
}

/**
 * The rule for naming someone ("match"): isMatch, and the leak tells them
 * from their closest plausible rival (`rivalP`, from closestRival, ≤
 * HINT_P). verdictOf and footageNeeded both use it.
 */
export function isNamed(
  evidence: Evidence,
  candidates: number,
  rivalP: number,
): boolean {
  return isMatch(evidence, candidates) && rivalP <= HINT_P;
}

/**
 * Among `rivals` that also fit the leak (false-match bound ≤ HINT_P among
 * `candidates`), the one the leak least clearly tells `codedOf` from:
 * its preferenceOver (`p`) and index; p 0 and index null when none fits.
 */
export function closestRival(
  pieces: PieceMeasure[],
  signsOf: SignsOf,
  codedOf: (piece: number) => number[][],
  rivals: ((piece: number) => number[][])[],
  candidates: number,
): { p: number; index: number | null } {
  let best: { p: number; index: number | null } = { p: 0, index: null };
  rivals.forEach((rival, index) => {
    const { p } = evidenceFor(pieces, signsOf, rival);
    if (falseMatchBound(p, candidates) > HINT_P) return;
    const preference = preferenceOver(pieces, signsOf, codedOf, rival);
    if (preference > best.p) best = { p: preference, index };
  });
  return best;
}

/**
 * How surely the leak favours candidate A over candidate B: only the
 * patterns where their expected signs differ say anything about which of
 * the two it is (on the others both fit alike). The chance that random
 * signs on those patterns favour A this much; 1 when they never differ on
 * the pieces seen (the leak can't tell them apart).
 */
export function preferenceOver(
  pieces: PieceMeasure[],
  signsOf: SignsOf,
  codedOfA: (piece: number) => number[][],
  codedOfB: (piece: number) => number[][],
): number {
  const terms: number[] = [];
  let s = 0;
  const chipsOf = (codes: number[][], signs: number[], piece: number) => {
    const sum = new Array(SLOTS).fill(0);
    for (const coded of codes) {
      const chips = pieceChips(signs, coded, piece);
      for (let j = 0; j < SLOTS; j++) sum[j] += chips[j];
    }
    return sum.map((v) => (codes.length ? v / Math.sqrt(codes.length) : 0));
  };
  for (const p of pieces) {
    const signs = signsOf(p.piece);
    const a = chipsOf(codedOfA(p.piece), signs, p.piece);
    const b = chipsOf(codedOfB(p.piece), signs, p.piece);
    for (let j = 0; j < SLOTS; j++) {
      const diff = (a[j] - b[j]) / 2;
      if (Math.abs(diff) < 1e-9) continue;
      const term = diff * p.y[j];
      s += term;
      terms.push(term);
    }
  }
  return terms.length === 0 ? 1 : signTail(terms, s);
}

/**
 * The call on the best candidate. `blindAgreement` is how well the code
 * decoded without candidates fits (blindDecode; null when it saw too
 * little): another viewer's code also correlates a little with a wrong
 * candidate, so a candidate that fits far worse than the decoded code is
 * not the one, however small its p. `rivalP` is preferenceOver the best
 * against its closest plausible rival (another viewer that also fits): a
 * match also needs the leak to tell the two apart (≤ HINT_P), else it is
 * only "possible".
 */
export function verdictOf(
  best: Evidence | null,
  candidates: number,
  blindAgreement: number | null,
  rivalP = 0,
): Verdict {
  if (!best) return "none";
  const chance = falseMatchBound(best.p, candidates);
  if (chance > HINT_P) return "none";
  if (
    blindAgreement !== null &&
    blindAgreement > 0.5 &&
    best.agreement < blindAgreement * 0.6
  ) {
    return "other-code";
  }
  return isNamed(best, candidates, rivalP) ? "match" : "possible";
}

/**
 * Decoding without candidates: every measured pattern votes for the coded
 * bit it carries, then soft Viterbi and the CRC (forensic-mark.ts). Needs
 * all 96 bits seen with evidence, i.e. 12 pieces (~48 s) at least, and a
 * single code; `code` is null otherwise (`bitsSeen` says how far it got).
 */
export function blindDecode(
  pieces: PieceMeasure[],
  signsOf: SignsOf,
): { code: string | null; agreement: number; bitsSeen: number } {
  const soft = new Float64Array(CODED_BITS);
  const seen = new Uint8Array(CODED_BITS);
  for (const p of pieces) {
    const signs = signsOf(p.piece);
    for (let j = 0; j < SLOTS; j++) {
      const bit = slotBit(p.piece, j);
      soft[bit] += signs[j] * p.y[j];
      // Seen only with evidence: a piece with no weight (frames only at
      // its fades) or a zero measure says nothing about the bit.
      if (p.weight > 0 && p.y[j] !== 0) seen[bit] = 1;
    }
  }
  const bitsSeen = seen.reduce((a, b) => a + b, 0);
  if (bitsSeen < CODED_BITS) return { code: null, agreement: 0, bitsSeen };
  const result = decodePayload(soft);
  // A code that fits the votes no better than chance is no reading.
  if (!(result.agreement > 0)) return { code: null, agreement: 0, bitsSeen };
  return { ...result, bitsSeen };
}

/* ─────────────────────────── time ─────────────────────────── */

/** Block means of a tiny frame: the numbers time alignment compares. */
export const FEATURE_GRID = 4;
export const FEATURES = FEATURE_GRID * FEATURE_GRID;

/**
 * Brightness of a 4×4 grid over the middle 70% of a tiny gray frame: the
 * edges are left out, where crops, black bars and a filmed frame's
 * surroundings differ most.
 */
export function frameFeatures(
  width: number,
  height: number,
  bytes: Uint8Array,
): Float32Array {
  const out = new Float32Array(FEATURES);
  const counts = new Float32Array(FEATURES);
  const x0 = width * 0.15;
  const x1 = width * 0.85;
  const y0 = height * 0.15;
  const y1 = height * 0.85;
  for (let y = 0; y < height; y++) {
    if (y + 0.5 < y0 || y + 0.5 > y1) continue;
    const gy = Math.min(
      FEATURE_GRID - 1,
      Math.floor(((y + 0.5 - y0) / (y1 - y0)) * FEATURE_GRID),
    );
    for (let x = 0; x < width; x++) {
      if (x + 0.5 < x0 || x + 0.5 > x1) continue;
      const gx = Math.min(
        FEATURE_GRID - 1,
        Math.floor(((x + 0.5 - x0) / (x1 - x0)) * FEATURE_GRID),
      );
      out[gy * FEATURE_GRID + gx] += bytes[y * width + x];
      counts[gy * FEATURE_GRID + gx] += 1;
    }
  }
  for (let i = 0; i < FEATURES; i++) out[i] /= Math.max(1, counts[i]);
  return out;
}

/** Samples per second of the time-alignment signal. */
export const SIGNAL_RATE = 10;

/** Features on a regular SIGNAL_RATE grid, starting at `start` seconds. */
export type Signal = { start: number; values: Float32Array[] };

/**
 * Resamples features taken at `times` onto a regular grid (nearest
 * sample), then makes each feature's temporal changes stand out: the
 * difference from its own running mean over ~2 s, scaled to unit spread.
 * What remains (cuts, motion, fades) survives crops and camera exposure.
 */
export function toSignal(times: number[], features: Float32Array[]): Signal {
  if (times.length === 0) return { start: 0, values: [] };
  const start = times[0];
  const length = Math.max(
    1,
    Math.round((times[times.length - 1] - start) * SIGNAL_RATE) + 1,
  );
  const raw: Float32Array[] = Array.from(
    { length: FEATURES },
    () => new Float32Array(length),
  );
  let at = 0;
  for (let i = 0; i < length; i++) {
    const t = start + i / SIGNAL_RATE;
    while (
      at + 1 < times.length &&
      Math.abs(times[at + 1] - t) <= Math.abs(times[at] - t)
    ) {
      at++;
    }
    for (let f = 0; f < FEATURES; f++) raw[f][i] = features[at][f];
  }
  const half = SIGNAL_RATE;
  const values = raw.map((series) => {
    const out = new Float32Array(length);
    const prefix = new Float64Array(length + 1);
    for (let i = 0; i < length; i++) prefix[i + 1] = prefix[i] + series[i];
    for (let i = 0; i < length; i++) {
      const a = Math.max(0, i - half);
      const b = Math.min(length, i + half + 1);
      out[i] = series[i] - (prefix[b] - prefix[a]) / (b - a);
    }
    let s2 = 0;
    for (let i = 0; i < length; i++) s2 += out[i] * out[i];
    const sd = Math.sqrt(s2 / length) || 1;
    for (let i = 0; i < length; i++) out[i] /= sd;
    return out;
  });
  return { start, values };
}

/** In-place iterative radix-2 FFT of (re, im); length a power of two. */
export function fft(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/**
 * Where `part` best fits inside `whole`, as a shift in samples (part sample
 * i ↔ whole sample i + shift), searching every shift that keeps at least
 * `minOverlap` samples in common: the summed correlation of all features,
 * divided by the overlap. Also how far the best stands out from the rest
 * (robust z: (best − median) / (1.4826 · MAD)).
 */
export function bestShift(
  part: Signal,
  whole: Signal,
  minOverlap: number,
): { shift: number; corr: number; z: number } | null {
  const a = part.values[0]?.length ?? 0;
  const b = whole.values[0]?.length ?? 0;
  if (a === 0 || b === 0) return null;
  let size = 1;
  while (size < a + b) size <<= 1;
  const acc = new Float64Array(size);
  for (let f = 0; f < FEATURES; f++) {
    const pr = new Float64Array(size);
    const pi = new Float64Array(size);
    const wr = new Float64Array(size);
    const wi = new Float64Array(size);
    for (let i = 0; i < a; i++) pr[i] = part.values[f][i];
    for (let i = 0; i < b; i++) wr[i] = whole.values[f][i];
    fft(pr, pi);
    fft(wr, wi);
    // corr[s] = Σ part[i]·whole[i+s]: whole × conj(part).
    for (let i = 0; i < size; i++) {
      const r = wr[i] * pr[i] + wi[i] * pi[i];
      const im = wi[i] * pr[i] - wr[i] * pi[i];
      wr[i] = r;
      wi[i] = im;
    }
    fft(wr, wi, true);
    for (let i = 0; i < size; i++) acc[i] += wr[i];
  }
  const scores: { shift: number; corr: number }[] = [];
  const need = Math.min(minOverlap, a, b);
  for (let shift = -(a - 1); shift <= b - 1; shift++) {
    const overlap = Math.min(a, b - shift) - Math.max(0, -shift);
    if (overlap < need) continue;
    const value = acc[(shift + size) % size];
    scores.push({ shift, corr: value / (overlap * FEATURES) });
  }
  if (scores.length === 0) return null;
  let best = scores[0];
  for (const s of scores) if (s.corr > best.corr) best = s;
  const sorted = scores.map((s) => s.corr).sort((x, y) => x - y);
  const median = sorted[Math.floor(sorted.length / 2)];
  const mad =
    sorted.map((x) => Math.abs(x - median)).sort((x, y) => x - y)[
      Math.floor(sorted.length / 2)
    ] || 1e-6;
  return {
    shift: best.shift,
    corr: best.corr,
    z: (best.corr - median) / (1.4826 * mad),
  };
}

/** Correlation of `part` at one shift into `whole` (as in bestShift). */
export function corrAt(
  part: Signal,
  whole: Signal,
  shift: number,
  from = 0,
  to = part.values[0]?.length ?? 0,
): number {
  let s = 0;
  let n = 0;
  const b = whole.values[0]?.length ?? 0;
  for (let i = from; i < to; i++) {
    const j = i + shift;
    if (j < 0 || j >= b) continue;
    for (let f = 0; f < FEATURES; f++)
      s += part.values[f][i] * whole.values[f][j];
    n++;
  }
  return n > 0 ? s / (n * FEATURES) : 0;
}

/** Where a stretch of the leak is on the stored timeline. */
export type Alignment = {
  /** Leak seconds from..to map to stored time leak second + offset. */
  leakFrom: number;
  leakTo: number;
  offset: number;
  corr: number;
};

/**
 * A window whose features vary less than this (mean square; the whole
 * leak's is 1) is a still: kept at its neighbour's shift, never searched.
 */
const STILL_ENERGY = 0.01;

function windowEnergy(signal: Signal, from: number, to: number): number {
  let sum = 0;
  for (const series of signal.values) {
    for (let i = from; i < to; i++) sum += series[i] * series[i];
  }
  return sum / Math.max(1, (to - from) * signal.values.length);
}

/** Seconds per window when aligning the leak piecewise. */
export const WINDOW_SECONDS = 10;

/**
 * The leak's place in the video, window by window: the best shift of the
 * whole leak first (FFT), then each window searched ±3 s around the shift of
 * its neighbour (so slow drift is followed), falling back to a search of
 * the whole video for a window that fits badly (a cut-together leak). A
 * window with too little motion to place keeps its neighbour's shift;
 * frames that then don't match the original are dropped when measured.
 */
export function alignLeak(
  leak: Signal,
  original: Signal,
): { windows: Alignment[]; corr: number; z: number } | null {
  const total = leak.values[0]?.length ?? 0;
  const global = bestShift(leak, original, 5 * SIGNAL_RATE);
  if (!global) return null;
  const size = WINDOW_SECONDS * SIGNAL_RATE;
  const windows: Alignment[] = [];
  let around = global.shift;
  const accept = Math.max(0.15, global.corr * 0.4);
  for (let from = 0; from < total; from += size) {
    const to = Math.min(total, from + size);
    if (to - from < SIGNAL_RATE * 2) break;
    let best = { shift: around, corr: -Infinity };
    for (let d = -3 * SIGNAL_RATE; d <= 3 * SIGNAL_RATE; d++) {
      const c = corrAt(leak, original, around + d, from, to);
      if (c > best.corr) best = { shift: around + d, corr: c };
    }
    // A window with (almost) no change in it (a still) can't be placed
    // anywhere; searching the whole video for it would only cost time.
    if (best.corr < accept && windowEnergy(leak, from, to) >= STILL_ENERGY) {
      const piece: Signal = {
        start: leak.start + from / SIGNAL_RATE,
        values: leak.values.map((v) => v.slice(from, to)),
      };
      const found = bestShift(piece, original, to - from);
      if (found && found.corr >= accept && found.z >= 6) {
        best = { shift: found.shift - from, corr: found.corr };
      }
    }
    // Little happens in this window (a still or a slow fade): the shift of
    // its neighbour holds, unless it clearly fits elsewhere.
    if (best.corr < accept) best = { shift: around, corr: best.corr };
    around = best.shift;
    // Between samples: the vertex of a parabola through the peak and its
    // neighbours (a frame matters; samples are 0.1 s apart).
    const before = corrAt(leak, original, best.shift - 1, from, to);
    const after = corrAt(leak, original, best.shift + 1, from, to);
    const curve = before - 2 * best.corr + after;
    const fraction =
      curve < 0
        ? Math.max(-0.5, Math.min(0.5, (before - after) / (2 * curve)))
        : 0;
    windows.push({
      leakFrom: leak.start + from / SIGNAL_RATE,
      leakTo: leak.start + to / SIGNAL_RATE,
      offset:
        original.start + (best.shift + fraction) / SIGNAL_RATE - leak.start,
      corr: best.corr,
    });
  }
  return { windows, corr: global.corr, z: global.z };
}

/** The stored time of leak second `t`, or null if no window covers it. */
export function storedTimeOf(windows: Alignment[], t: number): number | null {
  for (const w of windows) {
    if (t >= w.leakFrom && t < w.leakTo) return t + w.offset;
  }
  return null;
}

/** The secret signs per piece for a video, remembered (for scoring). */
export function signsCache(signs: (piece: number) => number[]): SignsOf {
  const memo = new Map<number, number[]>();
  return (piece) => {
    let s = memo.get(piece);
    if (!s) {
      s = signs(piece);
      memo.set(piece, s);
    }
    return s;
  };
}
