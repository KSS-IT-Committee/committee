/**
 * Pure decisions for the conversion worker: reading ffprobe's answer,
 * choosing the sizes to make, and the ffmpeg command line. No I/O here, so
 * it is unit-tested (worker/plan.test.ts).
 */

/** Seconds per piece; keyframes are forced on this grid. */
export const SEGMENT_SECONDS = 4;

/** Sizes viewers can pick, by the picture's shorter side (docs/design.md). */
export const QUALITIES = [480, 720, 1080] as const;

export type Probe = {
  /** ffprobe's index of the video stream to convert (`[0:<index>]`). */
  videoStream: number;
  /** Display size in square pixels (rotation and pixel shape applied). */
  width: number;
  height: number;
  durationSeconds: number;
  hasAudio: boolean;
};

export type Rendition = {
  /** The shorter side: 480, 720 or 1080 (lower for tiny sources). */
  quality: number;
  width: number;
  height: number;
  maxrate: string;
  bufsize: string;
};

type ProbeStream = {
  index?: number;
  codec_type?: string;
  width?: number;
  height?: number;
  duration?: string;
  sample_aspect_ratio?: string;
  disposition?: { attached_pic?: number };
  tags?: { rotate?: string };
  side_data_list?: { rotation?: number }[];
};

/** A sample (pixel) aspect ratio such as "16:15"; 1 when absent or unknown. */
function pixelShape(sar: string | undefined): number {
  const match = /^(\d+):(\d+)$/.exec(sar ?? "");
  if (!match) return 1;
  const ratio = Number(match[1]) / Number(match[2]);
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}

/**
 * The first real video stream of ffprobe's JSON (`-show_streams
 * -show_format`), skipping cover art, with width and height as displayed:
 * non-square pixels are stretched out (a 720x576 DVD frame with 16:15 pixels
 * shows as 768x576), and a phone video recorded sideways (stored landscape
 * with a 90° rotation flag) is turned upright. Null when the file has no
 * video stream, e.g. it isn't a video at all.
 */
export function readProbe(json: unknown): Probe | null {
  const data = json as {
    streams?: ProbeStream[];
    format?: { duration?: string };
  };
  const streams = Array.isArray(data?.streams) ? data.streams : [];
  const video = streams.find(
    (s) =>
      s.codec_type === "video" &&
      !s.disposition?.attached_pic &&
      Number(s.width) > 0 &&
      Number(s.height) > 0,
  );
  if (!video) return null;

  const rotation =
    video.side_data_list?.find((d) => typeof d.rotation === "number")
      ?.rotation ?? Number(video.tags?.rotate ?? 0);
  const sideways = Math.abs(Math.round(rotation / 90)) % 2 === 1;
  const storedWidth = Math.round(
    Number(video.width) * pixelShape(video.sample_aspect_ratio),
  );
  const storedHeight = Number(video.height);
  const width = sideways ? storedHeight : storedWidth;
  const height = sideways ? storedWidth : storedHeight;

  const durationSeconds = Number(data.format?.duration ?? video.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;

  return {
    // Streams are listed in index order, should `index` ever be missing.
    videoStream: Number.isInteger(video.index)
      ? Number(video.index)
      : streams.indexOf(video),
    width,
    height,
    durationSeconds,
    hasAudio: streams.some((s) => s.codec_type === "audio"),
  };
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

function rates(quality: number): { maxrate: string; bufsize: string } {
  // Caps on top of CRF so a noisy source can't blow up the uploader's quota.
  if (quality <= 480) return { maxrate: "1500k", bufsize: "3000k" };
  if (quality <= 720) return { maxrate: "3000k", bufsize: "6000k" };
  return { maxrate: "6000k", bufsize: "12000k" };
}

/**
 * The sizes to make: every standard one not bigger than the source (no
 * upscaling), or just the source size when it is smaller than 480.
 */
export function chooseRenditions(probe: Probe): Rendition[] {
  const short = Math.min(probe.width, probe.height);
  const landscape = probe.width >= probe.height;
  const picks: number[] = QUALITIES.filter((q) => q <= short);
  if (picks.length === 0) picks.push(Math.max(2, Math.floor(short / 2) * 2));
  return picks.map((quality) => {
    const scale = quality / short;
    return {
      quality,
      width: landscape ? even(probe.width * scale) : quality,
      height: landscape ? quality : even(probe.height * scale),
      ...rates(quality),
    };
  });
}

/**
 * One ffmpeg run that decodes the source once and writes every size as
 * ~4 s MPEG-TS pieces plus a CSV list of their start/end times:
 * `<outRoot>/<quality>/%05d.ts` and `<outRoot>/<quality>/list.csv`.
 * Only the stream readProbe chose is converted: `[0:v:0]` could be cover art.
 * Each size is scaled to exactly its planned square-pixel dimensions, so
 * setsar=1 keeps the source's display shape.
 */
export function ffmpegArgs(
  input: string,
  outRoot: string,
  renditions: Rendition[],
  source: Pick<Probe, "videoStream" | "hasAudio">,
  threads: number,
): string[] {
  const { videoStream, hasAudio } = source;
  if (!Number.isInteger(videoStream) || videoStream < 0) {
    throw new Error(`bad video stream index: ${videoStream}`);
  }
  // ffmpeg sizes its thread pools from the host's core count, not the
  // container's CPU limit, and every decoder/encoder thread holds frames: a 4K
  // source on a 16-core host reached the 1.5 GiB limit. Pin them instead.
  const t = String(threads);
  const n = renditions.length;
  const split =
    n === 1
      ? `[0:${videoStream}]null[s0]`
      : `[0:${videoStream}]split=${n}${renditions.map((_, i) => `[s${i}]`).join("")}`;
  const scales = renditions.map(
    (r, i) => `[s${i}]scale=${r.width}:${r.height},setsar=1[v${i}]`,
  );
  const args = [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-loglevel",
    "error",
    "-threads",
    t,
    "-i",
    input,
    "-filter_complex_threads",
    t,
    "-filter_complex",
    [split, ...scales].join(";"),
  ];
  renditions.forEach((r, i) => {
    const dir = `${outRoot}/${r.quality}`;
    args.push(
      "-map",
      `[v${i}]`,
      ...(hasAudio ? ["-map", "0:a:0"] : []),
      "-map_metadata",
      "-1",
      "-c:v",
      "libx264",
      "-threads",
      t,
      "-preset",
      "veryfast",
      "-crf",
      "22",
      "-maxrate",
      r.maxrate,
      "-bufsize",
      r.bufsize,
      "-profile:v",
      "high",
      "-pix_fmt",
      "yuv420p",
      // A keyframe every 4 s and none elsewhere, so every piece starts on
      // one and they are all ~4 s long.
      "-force_key_frames",
      `expr:gte(t,n_forced*${SEGMENT_SECONDS})`,
      "-sc_threshold",
      "0",
      ...(hasAudio ? ["-c:a", "aac", "-b:a", "128k", "-ac", "2"] : []),
      "-max_muxing_queue_size",
      "1024",
      "-f",
      "segment",
      "-segment_time",
      String(SEGMENT_SECONDS),
      // B-frames put the forced keyframe's timestamp a frame or two past the
      // 4 s mark; without slack the muxer would skip it and make 8 s pieces.
      "-segment_time_delta",
      "0.25",
      "-segment_format",
      "mpegts",
      "-segment_list",
      `${dir}/list.csv`,
      "-segment_list_type",
      "csv",
      `${dir}/%05d.ts`,
    );
  });
  return args;
}

/**
 * The segment muxer's CSV list (`name,start,end` per line) as the files in
 * order with their durations in seconds.
 */
export function readSegmentList(
  csv: string,
): { file: string; seconds: number }[] {
  return csv
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [file, start, end] = line.split(",");
      const seconds = Number(end) - Number(start);
      if (!file || !Number.isFinite(seconds) || seconds < 0) {
        throw new Error(`bad segment list line: ${line}`);
      }
      return { file, seconds: Math.round(seconds * 1000) / 1000 };
    });
}
