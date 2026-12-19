/**
 * Where a leaked copy sits among the stored videos, in time: the first
 * half of the detector (docs/design.md, "Invisible mark"), pure (no I/O)
 * and unit-tested. worker/forensic.ts decodes the sound and tiny frames;
 * lib/forensic-detect.ts then reads the mark at the placement found here.
 *
 * Footage from one fixed camera in one room looks the same for minutes on
 * end and across videos, so the picture's overall brightness can't place
 * it. The sound can: it is compared first (band energies, ~10 ms detail).
 * The picture is the fallback (and the check): movement per region rather
 * than brightness, so a still background weighs nothing.
 *
 * 1. Features: a few channels on a regular time grid, each made to show
 *    its changes (its running mean taken off) at unit spread.
 * 2. Search: the leak, cut into ~10 s windows, is compared with every
 *    video at every shift (normalized cross-correlation, by FFT). Each
 *    window's best shifts become hypotheses (video, offset).
 * 3. Placement: every hypothesis is scored on every window; windows that
 *    single one out (a robust z against all the window's shifts in all
 *    videos) support it. Hypotheses are picked by support, so a leak cut
 *    together from several parts gets one per part, and hypotheses that
 *    the same windows support about as well (the same footage in two
 *    videos, a song played twice) are kept as alternatives, for the
 *    picture and the mark to decide.
 */

/* ─────────────────────────── series ─────────────────────────── */

/** Channels on a regular grid of `rate` samples per second from `start`. */
export type Series = { rate: number; start: number; values: Float32Array[] };

export const seriesLength = (s: Series): number => s.values[0]?.length ?? 0;

/** Rows taken at `times` (sorted), onto a regular grid (nearest row). */
export function resample(
  times: number[],
  rows: Float32Array[],
  rate: number,
): Series {
  if (times.length === 0) return { rate, start: 0, values: [] };
  const channels = rows[0].length;
  const start = times[0];
  const length = Math.max(
    1,
    Math.round((times[times.length - 1] - start) * rate) + 1,
  );
  const values = Array.from(
    { length: channels },
    () => new Float32Array(length),
  );
  let at = 0;
  for (let i = 0; i < length; i++) {
    const t = start + i / rate;
    while (
      at + 1 < times.length &&
      Math.abs(times[at + 1] - t) <= Math.abs(times[at] - t)
    ) {
      at++;
    }
    for (let c = 0; c < channels; c++) values[c][i] = rows[at][c];
  }
  return { rate, start, values };
}

/** A channel's spread below this is no signal (digital silence, a still). */
const FLAT = 1e-4;

/**
 * Each channel's changes at unit spread: its running mean over ±`half`
 * seconds taken off, outliers clipped at `clip` robust sigmas (a burned-in
 * caption jumping, a cough), then scaled to unit variance. NaN (no data)
 * becomes 0, as does a channel that hardly changes at all.
 */
export function standardize(series: Series, half: number, clip = 3): Series {
  const n = seriesLength(series);
  const w = Math.max(1, Math.round(half * series.rate));
  const values = series.values.map((raw) => {
    const out = new Float32Array(n);
    const prefix = new Float64Array(n + 1);
    const counts = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      const v = raw[i];
      const ok = Number.isFinite(v);
      prefix[i + 1] = prefix[i] + (ok ? v : 0);
      counts[i + 1] = counts[i] + (ok ? 1 : 0);
    }
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(raw[i])) continue;
      const a = Math.max(0, i - w);
      const b = Math.min(n, i + w + 1);
      const c = counts[b] - counts[a];
      out[i] = raw[i] - (c > 0 ? (prefix[b] - prefix[a]) / c : raw[i]);
    }
    // Robust spread (median absolute value), then clip and rescale.
    const sample: number[] = [];
    const stride = Math.max(1, Math.floor(n / 20000));
    for (let i = 0; i < n; i += stride) sample.push(Math.abs(out[i]));
    sample.sort((x, y) => x - y);
    const robust = 1.4826 * (sample[Math.floor(sample.length / 2)] ?? 0);
    let s2 = 0;
    for (let i = 0; i < n; i++) s2 += out[i] * out[i];
    const sd = Math.sqrt(s2 / Math.max(1, n));
    const spread = Math.max(robust, sd * 0.2);
    if (!(spread > FLAT)) return new Float32Array(n);
    const limit = clip * spread;
    let t2 = 0;
    for (let i = 0; i < n; i++) {
      out[i] = Math.max(-limit, Math.min(limit, out[i]));
      t2 += out[i] * out[i];
    }
    const scale = Math.sqrt(t2 / Math.max(1, n)) || 1;
    for (let i = 0; i < n; i++) out[i] /= scale;
    return out;
  });
  return { rate: series.rate, start: series.start, values };
}

/** Means of `factor` consecutive samples (a coarser grid, same start). */
export function downsample(series: Series, factor: number): Series {
  const n = Math.floor(seriesLength(series) / factor);
  return {
    rate: series.rate / factor,
    start: series.start + (factor - 1) / (2 * series.rate),
    values: series.values.map((v) => {
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let k = 0; k < factor; k++) s += v[i * factor + k];
        out[i] = s / factor;
      }
      return out;
    }),
  };
}

/* ─────────────────────────── sound ─────────────────────────── */

/** Samples per second the sound is decoded at (mono). */
export const AUDIO_SAMPLE_RATE = 8000;
/** Feature samples per second of the sound (hop 20 ms). */
export const AUDIO_RATE = 50;
const AUDIO_HOP = AUDIO_SAMPLE_RATE / AUDIO_RATE;
const AUDIO_FFT = 512;
/** Bands, log-spaced over 150–3800 Hz (what survives a phone's mic). */
export const AUDIO_BANDS = 16;
const BAND_EDGES = Array.from(
  { length: AUDIO_BANDS + 1 },
  (_, i) => 150 * (3800 / 150) ** (i / AUDIO_BANDS),
);
const HANN = Float64Array.from(
  { length: AUDIO_FFT },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / AUDIO_FFT),
);

/**
 * Raw band log-energies of mono PCM at AUDIO_SAMPLE_RATE, starting at
 * `start` seconds: one row per 20 ms. Not standardized (a caller joining
 * several stretches standardizes the whole).
 */
export function audioBands(pcm: Float32Array, start: number): Series {
  const frames = Math.max(
    0,
    Math.floor((pcm.length - AUDIO_FFT) / AUDIO_HOP) + 1,
  );
  const values = Array.from(
    { length: AUDIO_BANDS },
    () => new Float32Array(frames),
  );
  const re = new Float64Array(AUDIO_FFT);
  const im = new Float64Array(AUDIO_FFT);
  const binHz = AUDIO_SAMPLE_RATE / AUDIO_FFT;
  const bandOf = new Int16Array(AUDIO_FFT / 2).fill(-1);
  for (let k = 1; k < AUDIO_FFT / 2; k++) {
    const f = k * binHz;
    for (let b = 0; b < AUDIO_BANDS; b++) {
      if (f >= BAND_EDGES[b] && f < BAND_EDGES[b + 1]) bandOf[k] = b;
    }
  }
  const energy = new Float64Array(AUDIO_BANDS);
  for (let t = 0; t < frames; t++) {
    const at = t * AUDIO_HOP;
    for (let i = 0; i < AUDIO_FFT; i++) {
      re[i] = pcm[at + i] * HANN[i];
      im[i] = 0;
    }
    fft(re, im);
    energy.fill(0);
    for (let k = 1; k < AUDIO_FFT / 2; k++) {
      const b = bandOf[k];
      if (b >= 0) energy[b] += re[k] * re[k] + im[k] * im[k];
    }
    for (let b = 0; b < AUDIO_BANDS; b++) {
      values[b][t] = Math.log(1e-7 + energy[b]);
    }
  }
  // Each row stands for its window's middle.
  return {
    rate: AUDIO_RATE,
    start: start + AUDIO_FFT / 2 / AUDIO_SAMPLE_RATE,
    values,
  };
}

/** How loud a stretch of PCM is (RMS). */
export function rms(pcm: Float32Array): number {
  let s = 0;
  for (let i = 0; i < pcm.length; i++) s += pcm[i] * pcm[i];
  return Math.sqrt(s / Math.max(1, pcm.length));
}

/** Sound features for matching: the bands' changes over ~1 s. */
export function audioFeatures(bands: Series): Series {
  return standardize(bands, 1);
}

/* ─────────────────────────── picture ─────────────────────────── */

/** Samples per second of the picture's features. */
/**
 * A gray frame shrunk to `toW`×`toH` by area averaging (each output pixel
 * is the mean of the input it covers, fractions weighted), like ffmpeg's
 * `flags=area`: one decode of a leak gives the frames to measure and the
 * tiny ones to place it.
 */
export function shrinkGray(
  data: Uint8Array,
  w: number,
  h: number,
  toW: number,
  toH: number,
): Uint8Array {
  // Per output column/row: the input pixels it covers, with weights.
  const spans = (n: number, to: number) =>
    Array.from({ length: to }, (_, o) => {
      const a = (o * n) / to;
      const b = ((o + 1) * n) / to;
      const parts: [number, number][] = [];
      for (let i = Math.floor(a); i < Math.min(n, Math.ceil(b)); i++) {
        const weight = Math.min(b, i + 1) - Math.max(a, i);
        if (weight > 1e-9) parts.push([i, weight / (b - a)]);
      }
      return parts;
    });
  const xs = spans(w, toW);
  const ys = spans(h, toH);
  const rows = new Float32Array(h * toW);
  for (let y = 0; y < h; y++) {
    for (let o = 0; o < toW; o++) {
      let sum = 0;
      for (const [x, weight] of xs[o]) sum += weight * data[y * w + x];
      rows[y * toW + o] = sum;
    }
  }
  const out = new Uint8Array(toW * toH);
  for (let o = 0; o < toH; o++) {
    for (let x = 0; x < toW; x++) {
      let sum = 0;
      for (const [y, weight] of ys[o]) sum += weight * rows[y * toW + x];
      out[o * toW + x] = Math.round(sum);
    }
  }
  return out;
}

export const VISUAL_RATE = 10;

const BRIGHT_GRID = 4;
const MOTION_GRID = 3;
/** A rectangle of a frame, in fractions of its width and height. */
export type Framing = { x: number; y: number; w: number; h: number };

/**
 * The picture's place in a leak tried by the coarse search: all of the
 * frame, or a centred part (a player in a window, a filmed screen).
 */
export const LEAK_FRAMINGS: Framing[] = [1, 0.8, 0.62].map((s) => ({
  x: (1 - s) / 2,
  y: (1 - s) / 2,
  w: s,
  h: s,
}));

/** Channels of coarseVisualRows: brightness, motion per cell, motion. */
export const COARSE_CHANNELS =
  BRIGHT_GRID * BRIGHT_GRID + MOTION_GRID * MOTION_GRID + 1;

/**
 * Per tiny gray frame, numbers that don't need to know where the picture
 * sits in the frame: brightness of a 4×4 grid and movement (mean absolute
 * change since the previous frame) of a 3×3 grid and overall, all over the
 * middle 70% (crops, black bars and a player's controls are at the edges).
 * Movement is a log, so a dancer counts even beside a bright stage.
 * `frame` is where the picture is assumed to be (fractions of the frame;
 * default all of it): a leak is also read as if the picture filled a
 * smaller centred part (screen recordings, a phone filming a screen).
 */
export function coarseVisualRows(
  width: number,
  height: number,
  frames: Uint8Array[],
  frame: Framing = { x: 0, y: 0, w: 1, h: 1 },
): Float32Array[] {
  const x0 = width * (frame.x + 0.15 * frame.w);
  const x1 = width * (frame.x + 0.85 * frame.w);
  const y0 = height * (frame.y + 0.15 * frame.h);
  const y1 = height * (frame.y + 0.85 * frame.h);
  const cell = (grid: number, x: number, y: number) => {
    const gx = Math.min(
      grid - 1,
      Math.floor(((x + 0.5 - x0) / (x1 - x0)) * grid),
    );
    const gy = Math.min(
      grid - 1,
      Math.floor(((y + 0.5 - y0) / (y1 - y0)) * grid),
    );
    return gy * grid + gx;
  };
  const inside: number[] = [];
  const brightCell: number[] = [];
  const motionCell: number[] = [];
  for (let y = 0; y < height; y++) {
    if (y + 0.5 < y0 || y + 0.5 > y1) continue;
    for (let x = 0; x < width; x++) {
      if (x + 0.5 < x0 || x + 0.5 > x1) continue;
      inside.push(y * width + x);
      brightCell.push(cell(BRIGHT_GRID, x, y));
      motionCell.push(cell(MOTION_GRID, x, y));
    }
  }
  const nb = BRIGHT_GRID * BRIGHT_GRID;
  const nm = MOTION_GRID * MOTION_GRID;
  const bCount = new Float32Array(nb);
  const mCount = new Float32Array(nm);
  for (let k = 0; k < inside.length; k++) {
    bCount[brightCell[k]]++;
    mCount[motionCell[k]]++;
  }
  return frames.map((data, f) => {
    const row = new Float32Array(COARSE_CHANNELS);
    const prev = f > 0 ? frames[f - 1] : null;
    let all = 0;
    for (let k = 0; k < inside.length; k++) {
      const i = inside[k];
      row[brightCell[k]] += data[i];
      if (prev) {
        const d = Math.abs(data[i] - prev[i]);
        row[nb + motionCell[k]] += d;
        all += d;
      }
    }
    for (let c = 0; c < nb; c++) row[c] /= Math.max(1, bCount[c]);
    for (let c = 0; c < nm; c++) {
      row[nb + c] = prev
        ? Math.log(1 + row[nb + c] / Math.max(1, mCount[c]))
        : NaN;
    }
    row[nb + nm] = prev ? Math.log(1 + all / Math.max(1, inside.length)) : NaN;
    return row;
  });
}

/** Coarse picture features for matching, from coarseVisualRows. */
export function coarseVisualFeatures(
  times: number[],
  rows: Float32Array[],
): Series {
  return standardize(resample(times, rows, VISUAL_RATE), 2);
}

/** Cells of the registered grid (in the original's picture). */
export const REG_COLS = 6;
export const REG_ROWS = 4;
const REG_SUB = 4;
export const REG_CHANNELS = REG_COLS * REG_ROWS * 2;

/** Sampling points per registered cell, in the original's 0..1 coords. */
export function registeredPoints(): { u: number; v: number; cell: number }[] {
  const out: { u: number; v: number; cell: number }[] = [];
  for (let cy = 0; cy < REG_ROWS; cy++) {
    for (let cx = 0; cx < REG_COLS; cx++) {
      for (let sy = 0; sy < REG_SUB; sy++) {
        for (let sx = 0; sx < REG_SUB; sx++) {
          out.push({
            u: (cx + (sx + 0.5) / REG_SUB) / REG_COLS,
            v: (cy + (sy + 0.5) / REG_SUB) / REG_ROWS,
            cell: cy * REG_COLS + cx,
          });
        }
      }
    }
  }
  return out;
}

/**
 * Brightness and movement per cell of a grid over the original's picture,
 * from samples (one value per registeredPoints point per frame, NaN where
 * the point is outside the leaked frame): the same numbers for the
 * original and for a leak whose picture's place is known (a warp), so a
 * still stage weighs nothing and the moving performers place it in time.
 */
export function registeredRows(samples: Float32Array[]): Float32Array[] {
  const points = registeredPoints();
  const cells = REG_COLS * REG_ROWS;
  return samples.map((s, f) => {
    const prev = f > 0 ? samples[f - 1] : null;
    const row = new Float32Array(REG_CHANNELS);
    const n = new Float32Array(cells);
    const m = new Float32Array(cells);
    for (let k = 0; k < points.length; k++) {
      const c = points[k].cell;
      if (!Number.isFinite(s[k])) continue;
      row[c] += s[k];
      n[c]++;
      if (prev && Number.isFinite(prev[k])) {
        row[cells + c] += Math.abs(s[k] - prev[k]);
        m[c]++;
      }
    }
    const per = REG_SUB * REG_SUB;
    for (let c = 0; c < cells; c++) {
      row[c] = n[c] >= per / 2 ? row[c] / n[c] : NaN;
      row[cells + c] =
        prev && m[c] >= per / 2 ? Math.log(1 + row[cells + c] / m[c]) : NaN;
    }
    return row;
  });
}

/** Registered picture features for matching, from registeredRows. */
export function registeredFeatures(
  times: number[],
  rows: Float32Array[],
): Series {
  return standardize(resample(times, rows, VISUAL_RATE), 2);
}

/* ─────────────────────────── search ─────────────────────────── */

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

/** Seconds per window the leak is searched in. */
export const WINDOW_SECONDS = 10;

/** A stretch of the leak searched on its own (sample indices). */
export type Window = { from: number; to: number };

/** The leak cut into windows (the last absorbs a short tail). */
export function leakWindows(leak: Series): Window[] {
  const n = seriesLength(leak);
  const size = Math.round(WINDOW_SECONDS * leak.rate);
  const out: Window[] = [];
  for (let from = 0; from < n; from += size) {
    const to = Math.min(n, from + size);
    if (to - from < size / 2 && out.length > 0) {
      out[out.length - 1].to = to;
    } else if (to - from >= Math.min(size / 2, n)) {
      out.push({ from, to });
    }
  }
  return out;
}

/** A shift worth trying: leak second t ↔ stored second t + offset. */
export type Peak = { video: number; offset: number; corr: number };

/** One window's search: its best shifts and how all shifts were spread. */
export type WindowSearch = {
  peaks: Peak[];
  /** Median and robust spread of the correlation over all shifts. */
  median: number;
  spread: number;
};

/** Energy of a window of a series (Σ over channels). */
function energyOf(s: Series, from: number, to: number): number {
  let e = 0;
  for (const v of s.values) for (let i = from; i < to; i++) e += v[i] * v[i];
  return e;
}

/**
 * Normalized cross-correlation of `part` (samples from..to of `leak`) with
 * `whole` at sample shift `shift` (leak i ↔ whole i + shift): Σ a·b /
 * √(Σa² Σb²) over the samples both have. 0 where either side is silent.
 */
/** Share of a stretch that must lie inside a video to be compared there. */
const MIN_OVERLAP = 0.6;

/**
 * Normalised correlation of leak samples from..to against `whole` at
 * `shift`; NaN when less than MIN_OVERLAP of them fall inside it.
 */
export function corrAt(
  leak: Series,
  whole: Series,
  shift: number,
  from: number,
  to: number,
): number {
  const b = seriesLength(whole);
  // As in searchWindows: a shift must keep MIN_OVERLAP of the stretch
  // inside the video, else a few samples at its edge could fit by chance.
  const inside = Math.min(to, b - shift) - Math.max(from, -shift);
  if (inside < Math.ceil((to - from) * MIN_OVERLAP)) return NaN;
  let ab = 0;
  let aa = 0;
  let bb = 0;
  const channels = Math.min(leak.values.length, whole.values.length);
  for (let c = 0; c < channels; c++) {
    const x = leak.values[c];
    const y = whole.values[c];
    for (let i = from; i < to; i++) {
      const j = i + shift;
      if (j < 0 || j >= b) continue;
      ab += x[i] * y[j];
      aa += x[i] * x[i];
      bb += y[j] * y[j];
    }
  }
  return aa > 1e-9 && bb > 1e-9 ? ab / Math.sqrt(aa * bb) : 0;
}

const PEAKS_PER_VIDEO = 3;
/** Peaks of one video and window closer than this (seconds) are one. */
const PEAK_GAP = 2;
/** Shifts kept per window for its spread (a sample). */
const SPREAD_SAMPLE = 40_000;

/**
 * Every window of `leak` (and the whole leak, as the last entry) against
 * every video, by FFT: the best few shifts per video and window, and the
 * spread of all shifts. A window must lie at least 60% inside a video to
 * count there. Videos are taken one at a time (memory).
 */
export function searchWindows(
  leak: Series,
  videos: Series[],
  windows: Window[],
): WindowSearch[] {
  const all: Window[] = [...windows, { from: 0, to: seriesLength(leak) }];
  const peaks: Peak[][] = all.map(() => []);
  const samples: number[][] = all.map(() => []);
  const channels = leak.values.length;
  const leakEnergy = all.map((w) => energyOf(leak, w.from, w.to));
  for (const [v, video] of videos.entries()) {
    const nv = seriesLength(video);
    if (nv === 0 || video.values.length !== channels) continue;
    const longest = Math.max(...all.map((w) => w.to - w.from));
    let size = 1;
    while (size < nv + longest) size <<= 1;
    // The video's spectra, once per video.
    const spectra = video.values.map((ch) => {
      const re = new Float64Array(size);
      const im = new Float64Array(size);
      re.set(ch);
      fft(re, im);
      return { re, im };
    });
    // Running energy of the video (Σ over channels) for normalizing.
    const prefix = new Float64Array(nv + 1);
    for (let i = 0; i < nv; i++) {
      let e = 0;
      for (const ch of video.values) e += ch[i] * ch[i];
      prefix[i + 1] = prefix[i] + e;
    }
    for (const [k, w] of all.entries()) {
      const len = w.to - w.from;
      if (len <= 0 || !(leakEnergy[k] > 1e-9)) continue;
      const accRe = new Float64Array(size);
      const accIm = new Float64Array(size);
      for (let c = 0; c < channels; c++) {
        const re = new Float64Array(size);
        const im = new Float64Array(size);
        re.set(leak.values[c].subarray(w.from, w.to));
        fft(re, im);
        const s = spectra[c];
        // corr[s] = Σ part[i]·whole[i+s]: whole × conj(part).
        for (let i = 0; i < size; i++) {
          accRe[i] += s.re[i] * re[i] + s.im[i] * im[i];
          accIm[i] += s.im[i] * re[i] - s.re[i] * im[i];
        }
      }
      fft(accRe, accIm, true);
      const need = Math.ceil(len * MIN_OVERLAP);
      const found: { shift: number; corr: number }[] = [];
      const stride = Math.max(1, Math.floor((nv + len) / SPREAD_SAMPLE));
      let counter = 0;
      // Shift j: window sample 0 ↔ video sample j.
      for (let j = -(len - need); j <= nv - need; j++) {
        const a = Math.max(0, j);
        const b = Math.min(nv, j + len);
        if (b - a < need) continue;
        const eb = prefix[b] - prefix[a];
        // The leak's energy only over the overlap would be exact; the
        // window's whole energy is close enough and keeps this O(1).
        const corr =
          eb > 1e-9
            ? accRe[(j + size) % size] / Math.sqrt(leakEnergy[k] * eb)
            : 0;
        if (counter++ % stride === 0) samples[k].push(corr);
        found.push({ shift: j, corr });
      }
      found.sort((x, y) => y.corr - x.corr);
      const kept: { shift: number; corr: number }[] = [];
      const gap = PEAK_GAP * leak.rate;
      for (const f of found) {
        if (kept.length >= PEAKS_PER_VIDEO) break;
        if (kept.every((p) => Math.abs(p.shift - f.shift) > gap)) kept.push(f);
      }
      for (const p of kept) {
        peaks[k].push({
          video: v,
          offset:
            video.start +
            p.shift / video.rate -
            (leak.start + w.from / leak.rate),
          corr: p.corr,
        });
      }
    }
  }
  return all.map((_, k) => {
    const sorted = samples[k].sort((x, y) => x - y);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const mad =
      sorted.map((x) => Math.abs(x - median)).sort((x, y) => x - y)[
        Math.floor(sorted.length / 2)
      ] ?? 0;
    return {
      peaks: peaks[k].sort((x, y) => y.corr - x.corr),
      median,
      spread: Math.max(1e-3, 1.4826 * mad),
    };
  });
}

/** A video and a constant offset, and how each window takes it. */
export type Hypothesis = {
  video: number;
  /** Stored second = leak second + offset. */
  offset: number;
  /** Per window: the correlation near this offset, and its robust z. */
  corr: number[];
  z: number[];
  /** Per window: the offset refined to the window's own best (±0.5 s). */
  offsets: number[];
};

/** Hypotheses closer than this (seconds) in one video are one. */
const SAME_OFFSET = 0.6;
/** A window places a hypothesis on its own at this z. */
export const SUPPORT_Z = 6;
/** ...or when it is this close to the window's best. */
const SUPPORT_SHARE = 0.6;
/** Hypotheses scored per leak (the best peaks first). */
const MAX_HYPOTHESES = 24;

/**
 * Hypotheses from the windows' peaks (and the whole leak's), each scored
 * on every window, searching ±0.5 s around its offset.
 */
export function hypothesesFrom(
  leak: Series,
  videos: Series[],
  windows: Window[],
  searched: WindowSearch[],
): Hypothesis[] {
  const candidates: Peak[] = [];
  const zOf = (k: number, corr: number) =>
    (corr - searched[k].median) / searched[k].spread;
  const ranked = searched
    .flatMap((s, k) => s.peaks.map((p) => ({ p, z: zOf(k, p.corr) })))
    .sort((a, b) => b.z - a.z);
  for (const { p, z } of ranked) {
    if (candidates.length >= MAX_HYPOTHESES) break;
    if (z < SUPPORT_Z / 2) break;
    if (
      candidates.some(
        (c) =>
          c.video === p.video && Math.abs(c.offset - p.offset) < SAME_OFFSET,
      )
    ) {
      continue;
    }
    candidates.push(p);
  }
  const radius = Math.round(0.5 * leak.rate);
  return candidates.map((c) => {
    const video = videos[c.video];
    const corr: number[] = [];
    const z: number[] = [];
    const offsets: number[] = [];
    for (const [k, w] of windows.entries()) {
      const base = Math.round(
        (leak.start + c.offset - video.start) * video.rate,
      );
      let best = { shift: base, corr: -Infinity };
      for (let d = -radius; d <= radius; d++) {
        const value = corrAt(leak, video, base + d, w.from, w.to);
        if (value > best.corr) best = { shift: base + d, corr: value };
      }
      // Between samples: the vertex of a parabola through the peak.
      const before = corrAt(leak, video, best.shift - 1, w.from, w.to);
      const after = corrAt(leak, video, best.shift + 1, w.from, w.to);
      const curve = before - 2 * best.corr + after;
      const fraction =
        curve < 0
          ? Math.max(-0.5, Math.min(0.5, (before - after) / (2 * curve)))
          : 0;
      if (!Number.isFinite(best.corr)) {
        // The window isn't inside the video at this offset.
        corr.push(0);
        z.push(zOf(k, 0));
        offsets.push(c.offset);
        continue;
      }
      corr.push(best.corr);
      z.push(zOf(k, best.corr));
      offsets.push(
        video.start + (best.shift + fraction) / video.rate - leak.start,
      );
    }
    return { video: c.video, offset: c.offset, corr, z, offsets };
  });
}

/** Where a stretch of the leak is on a video's stored timeline. */
export type Alignment = {
  /** Leak seconds from..to map to stored second = leak second + offset. */
  leakFrom: number;
  leakTo: number;
  offset: number;
  /** The window placed it on its own (else it fills a gap). */
  supported: boolean;
  corr: number;
  z: number;
};

/** One video's share of a placement. */
export type Placement = {
  video: number;
  windows: Alignment[];
  /** Windows that placed it on their own, and their mean z. */
  support: number;
  meanZ: number;
  /**
   * Other (video, offset)s that one part's windows (those placed at about
   * `of`) take about as well.
   */
  alternatives: Alternative[];
};

export type Alternative = {
  video: number;
  offset: number;
  meanZ: number;
  /** The offset of the part it stands in for. */
  of: number;
  /** That part's windows (their leakFrom, seconds). */
  part: number[];
};

/** Hypotheses as close as this share of the best's z are alternatives. */
const ALTERNATIVE_SHARE = 0.8;
/** At most this many parts in a leak cut together. */
const MAX_PARTS = 4;

/**
 * Which hypothesis explains which windows: greedily the one most windows
 * support, then the one most of the rest support, … A window only goes to
 * a hypothesis it supports; a window that supports none between (or next
 * to) windows of one hypothesis takes it too (a quiet or still moment in
 * one continuous stretch). A later part stays in a video already picked
 * when that video has it about as well (the same footage in two videos:
 * a cut-together leak is one video's, not a mix). Grouped per video, best
 * first; each part's alternatives are the hypotheses its windows support
 * about as well.
 */
export function placeLeak(
  leak: Series,
  windows: Window[],
  hypotheses: Hypothesis[],
): Placement[] {
  const n = windows.length;
  const bestZ = windows.map((_, k) =>
    Math.max(-Infinity, ...hypotheses.map((h) => h.z[k])),
  );
  const supports = (h: Hypothesis, k: number) =>
    h.z[k] >= SUPPORT_Z && h.z[k] >= SUPPORT_SHARE * bestZ[k];
  const owner = new Array<number>(n).fill(-1);
  const picked: number[] = [];
  for (let part = 0; part < MAX_PARTS; part++) {
    const scored = hypotheses.map((h, i) => {
      let count = 0;
      let zs = 0;
      for (let k = 0; k < n; k++) {
        if (owner[k] === -1 && supports(h, k)) {
          count++;
          zs += h.z[k];
        }
      }
      // One window alone may be a fluke (a short tail, a chord heard
      // elsewhere); it must then stand out twice as far.
      const strong = !picked.includes(i) && (count >= 2 || zs >= 2 * SUPPORT_Z);
      return { i, count, zs, strong, score: count + zs / 1000 };
    });
    let top = null as (typeof scored)[number] | null;
    for (const c of scored) {
      if (c.strong && (!top || c.score > top.score)) top = c;
    }
    if (!top) break;
    const videos = picked.map((i) => hypotheses[i].video);
    for (const c of scored) {
      if (
        c.strong &&
        videos.includes(hypotheses[c.i].video) &&
        !videos.includes(hypotheses[top.i].video) &&
        c.count >= top.count &&
        c.zs >= ALTERNATIVE_SHARE * top.zs
      ) {
        top = c;
      }
    }
    const best = top.i;
    picked.push(best);
    for (let k = 0; k < n; k++) {
      if (owner[k] === -1 && supports(hypotheses[best], k)) owner[k] = best;
    }
  }
  // A leak cut together from parts that are all in one video (and some
  // also elsewhere) is that video's: move every part there when each has
  // a hypothesis in it about as good on its own windows.
  if (picked.length > 1) {
    const windowsOf = (i: number) =>
      owner.flatMap((o, k) => (o === i ? [k] : []));
    const meanOn = (g: Hypothesis, ks: number[]) =>
      ks.reduce((sum, k) => sum + g.z[k], 0) / Math.max(1, ks.length);
    const standIns = picked.map((i) => {
      const ks = windowsOf(i);
      const own = meanOn(hypotheses[i], ks);
      return hypotheses.flatMap((g, j) =>
        j === i || meanOn(g, ks) >= ALTERNATIVE_SHARE * own
          ? [{ j, video: g.video, mean: meanOn(g, ks) }]
          : [],
      );
    });
    let common = null as { video: number; total: number } | null;
    for (const c of standIns[0]) {
      if (common?.video === c.video) continue;
      const each = standIns.map((list) =>
        Math.max(
          -Infinity,
          ...list.filter((x) => x.video === c.video).map((x) => x.mean),
        ),
      );
      if (each.some((m) => m === -Infinity)) continue;
      const total = each.reduce((a, b) => a + b, 0);
      if (!common || total > common.total) common = { video: c.video, total };
    }
    const now = new Set(picked.map((i) => hypotheses[i].video));
    const target = common?.video ?? null;
    if (target !== null && !(now.size === 1 && now.has(target))) {
      for (const [part, i] of [...picked.entries()]) {
        const ks = windowsOf(i);
        const into = standIns[part]
          .filter((x) => x.video === target)
          .sort((a, b) => b.mean - a.mean)[0];
        picked[part] = into.j;
        for (const k of ks) owner[k] = into.j;
      }
    }
  }
  const supported = owner.map((o) => o >= 0);
  // Gaps: between two windows of one hypothesis, or at either end next to one.
  for (let k = 0; k < n; k++) {
    if (owner[k] >= 0) continue;
    // Only windows that placed it on their own count as neighbours, so a
    // long still stretch at an end isn't carried along window by window.
    let before = k - 1;
    while (before >= 0 && !supported[before]) before--;
    let after = k + 1;
    while (after < n && !supported[after]) after++;
    const b = before >= 0 ? owner[before] : -1;
    const a = after < n ? owner[after] : -1;
    if (b >= 0 && (a === b || (a < 0 && k === before + 1))) owner[k] = b;
    else if (a >= 0 && b < 0 && k === after - 1) owner[k] = a;
  }
  const secondsOf = (i: number) => leak.start + i / leak.rate;
  const byVideo = new Map<number, Placement>();
  for (const i of picked) {
    const h = hypotheses[i];
    let p = byVideo.get(h.video);
    if (!p) {
      p = {
        video: h.video,
        windows: [],
        support: 0,
        meanZ: 0,
        alternatives: [],
      };
      byVideo.set(h.video, p);
    }
    const mine: number[] = [];
    for (let k = 0; k < n; k++) {
      if (owner[k] !== i) continue;
      mine.push(k);
      p.windows.push({
        leakFrom: secondsOf(windows[k].from),
        leakTo: secondsOf(windows[k].to),
        // A window that places it uses its own refinement; one filling a
        // gap keeps the hypothesis's own.
        offset: supported[k] ? h.offsets[k] : h.offset,
        supported: supported[k],
        corr: h.corr[k],
        z: h.z[k],
      });
    }
    const own = mine.filter((k) => supported[k]);
    const meanOf = (g: Hypothesis) =>
      own.reduce((s, k) => s + g.z[k], 0) / Math.max(1, own.length);
    const mean = meanOf(h);
    p.support += own.length;
    p.meanZ = Math.max(p.meanZ, mean);
    for (const [j, g] of hypotheses.entries()) {
      if (j === i || picked.includes(j)) continue;
      if (g.video === h.video && Math.abs(g.offset - h.offset) < 2) continue;
      const m = meanOf(g);
      if (own.length > 0 && m >= ALTERNATIVE_SHARE * mean) {
        p.alternatives.push({
          video: g.video,
          offset: g.offset,
          meanZ: m,
          of: h.offset,
          part: mine.map((k) => secondsOf(windows[k].from)),
        });
      }
    }
  }
  for (const p of byVideo.values()) {
    p.windows.sort((a, b) => a.leakFrom - b.leakFrom);
    p.alternatives.sort((a, b) => b.meanZ - a.meanZ);
  }
  return [...byVideo.values()].sort(
    (a, b) => b.support - a.support || b.meanZ - a.meanZ,
  );
}

/** The placement of an alternative: its part's windows at its offset. */
export function alternativePlacement(
  leak: Series,
  windows: Window[],
  placement: Placement,
  alternative: Alternative,
  hypotheses: Hypothesis[],
): Placement {
  const h = hypotheses.find(
    (g) =>
      g.video === alternative.video &&
      Math.abs(g.offset - alternative.offset) < 1e-9,
  );
  const secondsOf = (i: number) => leak.start + i / leak.rate;
  const placed = {
    video: alternative.video,
    // Only the part it stands in for.
    windows: placement.windows
      .filter((w) =>
        alternative.part.some((from) => Math.abs(from - w.leakFrom) < 1e-6),
      )
      .map((w) => {
        const k = windows.findIndex(
          (x) => Math.abs(secondsOf(x.from) - w.leakFrom) < 1e-9,
        );
        const supported = h !== undefined && k >= 0 && h.z[k] >= SUPPORT_Z;
        return {
          ...w,
          offset: supported ? h.offsets[k] : alternative.offset,
          supported,
          corr: h && k >= 0 ? h.corr[k] : 0,
          z: h && k >= 0 ? h.z[k] : 0,
        };
      }),
    support: 0,
    meanZ: alternative.meanZ,
    alternatives: [],
  };
  placed.support = placed.windows.filter((w) => w.supported).length;
  return placed;
}

/** Seconds of the leak that both place by their own (supported) windows. */
export function sharedLeakSeconds(a: Alignment[], b: Alignment[]): number {
  let shared = 0;
  for (const x of a) {
    if (!x.supported) continue;
    for (const y of b) {
      if (!y.supported) continue;
      shared += Math.max(
        0,
        Math.min(x.leakTo, y.leakTo) - Math.max(x.leakFrom, y.leakFrom),
      );
    }
  }
  return shared;
}

/**
 * The two place the same part of the leak: they share half a window, or
 * (a leak or part shorter than that) half of what the shorter one places.
 * Parts of the leak placed apart share nothing.
 */
export function placeSameLeak(a: Alignment[], b: Alignment[]): boolean {
  const own = (w: Alignment[]) =>
    w.reduce((s, x) => s + (x.supported ? x.leakTo - x.leakFrom : 0), 0);
  const shared = sharedLeakSeconds(a, b);
  const need = Math.min(WINDOW_SECONDS / 2, Math.min(own(a), own(b)) / 2);
  return shared > 0 && shared >= need;
}

/** The stored second of leak second `t`, or null if no window covers it. */
export function storedTimeOf(windows: Alignment[], t: number): number | null {
  for (const w of windows) {
    if (t >= w.leakFrom && t < w.leakTo) return t + w.offset;
  }
  return null;
}

/**
 * The best offset near `offset` for leak seconds from..to, on finer
 * series (searching ±`radius` seconds), or null if there's nothing to go
 * by. For refining a coarse placement with the 50 Hz sound.
 */
export function refineOffset(
  leak: Series,
  whole: Series,
  offset: number,
  leakFrom: number,
  leakTo: number,
  radius: number,
): { offset: number; corr: number } | null {
  const from = Math.max(0, Math.round((leakFrom - leak.start) * leak.rate));
  const to = Math.min(
    seriesLength(leak),
    Math.round((leakTo - leak.start) * leak.rate),
  );
  if (to - from < leak.rate) return null;
  const base = Math.round((leak.start + offset - whole.start) * whole.rate);
  const r = Math.round(radius * whole.rate);
  let best = { shift: base, corr: -Infinity };
  for (let d = -r; d <= r; d++) {
    const c = corrAt(leak, whole, base + d, from, to);
    if (c > best.corr) best = { shift: base + d, corr: c };
  }
  if (!(best.corr > 0)) return null;
  const before = corrAt(leak, whole, best.shift - 1, from, to);
  const after = corrAt(leak, whole, best.shift + 1, from, to);
  const curve = before - 2 * best.corr + after;
  const fraction =
    curve < 0
      ? Math.max(-0.5, Math.min(0.5, (before - after) / (2 * curve)))
      : 0;
  return {
    offset: whole.start + (best.shift + fraction) / whole.rate - leak.start,
    corr: best.corr,
  };
}

/** Every placement of a leak's series among videos' series, best first. */
export function findPlacements(
  leak: Series,
  videos: Series[],
): {
  windows: Window[];
  hypotheses: Hypothesis[];
  placements: Placement[];
} {
  const windows = leakWindows(leak);
  if (windows.length === 0) return { windows, hypotheses: [], placements: [] };
  const searched = searchWindows(leak, videos, windows);
  const hypotheses = hypothesesFrom(leak, videos, windows, searched);
  return {
    windows,
    hypotheses,
    placements: placeLeak(leak, windows, hypotheses),
  };
}
