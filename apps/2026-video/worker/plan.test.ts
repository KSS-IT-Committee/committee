import { describe, expect, it } from "vitest";

import {
  chooseRenditions,
  ffmpegArgs,
  type Probe,
  readProbe,
  readSegmentList,
} from "./plan.ts";

const probe = (width: number, height: number): Probe => ({
  width,
  height,
  durationSeconds: 10,
  hasAudio: true,
});

describe("readProbe", () => {
  it("reads the first real video stream and the duration", () => {
    expect(
      readProbe({
        streams: [
          {
            codec_type: "video",
            width: 300,
            height: 300,
            disposition: { attached_pic: 1 },
          },
          { codec_type: "audio" },
          { codec_type: "video", width: 1920, height: 1080 },
        ],
        format: { duration: "15.02" },
      }),
    ).toEqual({
      width: 1920,
      height: 1080,
      durationSeconds: 15.02,
      hasAudio: true,
    });
  });

  it("swaps width and height for a sideways phone video", () => {
    const sideways = (extra: object) =>
      readProbe({
        streams: [{ codec_type: "video", width: 1920, height: 1080, ...extra }],
        format: { duration: "3" },
      });
    expect(sideways({ side_data_list: [{ rotation: -90 }] })).toMatchObject({
      width: 1080,
      height: 1920,
    });
    expect(sideways({ tags: { rotate: "270" } })).toMatchObject({
      width: 1080,
    });
    expect(sideways({ side_data_list: [{ rotation: 180 }] })).toMatchObject({
      width: 1920,
    });
  });

  it("returns null without a video stream or duration", () => {
    expect(
      readProbe({
        streams: [{ codec_type: "audio" }],
        format: { duration: "3" },
      }),
    ).toBeNull();
    expect(
      readProbe({
        streams: [{ codec_type: "video", width: 640, height: 360 }],
        format: {},
      }),
    ).toBeNull();
    expect(readProbe(null)).toBeNull();
  });
});

describe("chooseRenditions", () => {
  const sizes = (p: Probe) =>
    chooseRenditions(p).map((r) => `${r.width}x${r.height}`);

  it("makes every standard size up to the source, never upscaling", () => {
    expect(sizes(probe(3840, 2160))).toEqual([
      "854x480",
      "1280x720",
      "1920x1080",
    ]);
    expect(sizes(probe(1920, 1080))).toEqual([
      "854x480",
      "1280x720",
      "1920x1080",
    ]);
    expect(sizes(probe(1280, 720))).toEqual(["854x480", "1280x720"]);
    expect(sizes(probe(1000, 700))).toEqual(["686x480"]);
  });

  it("measures portrait videos by their width", () => {
    expect(sizes(probe(1080, 1920))).toEqual([
      "480x854",
      "720x1280",
      "1080x1920",
    ]);
  });

  it("keeps a tiny source at its own (even) size", () => {
    expect(chooseRenditions(probe(641, 361))).toEqual([
      expect.objectContaining({ quality: 360, width: 640, height: 360 }),
    ]);
  });
});

describe("ffmpegArgs", () => {
  const renditions = chooseRenditions(probe(1920, 1080));

  it("decodes once and writes one 4 s segmented output per size", () => {
    const args = ffmpegArgs("/in.part", "/w", renditions, true, 2);
    expect(args.slice(0, 11)).toEqual([
      "-hide_banner",
      "-nostdin",
      "-y",
      "-loglevel",
      "error",
      "-threads",
      "2",
      "-i",
      "/in.part",
      "-filter_complex_threads",
      "2",
    ]);
    // Decoder, filters and each of the 3 encoders all pinned to 2 threads.
    expect(args.filter((a) => a === "-threads")).toHaveLength(4);
    expect(args[args.indexOf("-filter_complex") + 1]).toBe(
      "[0:v:0]split=3[s0][s1][s2];[s0]scale=854:480,setsar=1[v0];" +
        "[s1]scale=1280:720,setsar=1[v1];[s2]scale=1920:1080,setsar=1[v2]",
    );
    expect(args.filter((a) => a === "libx264")).toHaveLength(3);
    expect(args.filter((a) => a === "expr:gte(t,n_forced*4)")).toHaveLength(3);
    expect(args.filter((a) => a === "-sc_threshold")).toHaveLength(3);
    expect(args.filter((a) => a === "-segment_time_delta")).toHaveLength(3);
    expect(args).toContain("/w/720/%05d.ts");
    expect(args).toContain("/w/1080/list.csv");
    expect(args.filter((a) => a === "0:a:0")).toHaveLength(3);
    expect(args[args.indexOf("-crf") + 1]).toBe("22");
    expect(args[args.indexOf("-preset") + 1]).toBe("veryfast");
  });

  it("leaves audio out for a silent video and skips split for one size", () => {
    const args = ffmpegArgs("/in", "/w", renditions.slice(0, 1), false, 2);
    expect(args).not.toContain("0:a:0");
    expect(args).not.toContain("aac");
    expect(args[args.indexOf("-filter_complex") + 1]).toBe(
      "[0:v:0]null[s0];[s0]scale=854:480,setsar=1[v0]",
    );
  });
});

describe("readSegmentList", () => {
  it("turns start/end times into durations", () => {
    expect(
      readSegmentList("00000.ts,0.000000,4.004000\n00001.ts,4.004000,6.5\n"),
    ).toEqual([
      { file: "00000.ts", seconds: 4.004 },
      { file: "00001.ts", seconds: 2.496 },
    ]);
    expect(readSegmentList("")).toEqual([]);
  });

  it("rejects garbage", () => {
    expect(() => readSegmentList("x,abc,1")).toThrow();
  });
});
