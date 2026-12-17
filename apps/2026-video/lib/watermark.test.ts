import { describe, expect, it } from "vitest";

import {
  encoderThreads,
  pieceEncodeArgs,
  pieceMimeType,
  watermarkFilter,
  watermarkText,
} from "./watermark";

const seeds = { ax: 37, bx: 5, ay: 61, by: 90 };
const font = "/usr/share/fonts/dejavu/DejaVuSans.ttf";

describe("watermarkText", () => {
  it("keeps plain IDs and replaces anything a filter could misread", () => {
    expect(watermarkText("4D11", "AB12CD")).toBe("4D11 AB12CD");
    expect(watermarkText("a'b:c\\d%e", "X")).toBe("a?b?c?d?e X");
    expect(watermarkText("山田", "X")).toBe("?? X");
  });
});

describe("watermarkFilter", () => {
  it("draws small, faint text that jumps every 3 s", () => {
    const filter = watermarkFilter({
      text: "4D11 AB12CD",
      height: 720,
      seeds,
      fontFile: font,
    });
    expect(filter).toContain("text='4D11 AB12CD'");
    expect(filter).toContain("expansion=none");
    expect(filter).toContain("fontsize=24");
    expect(filter).toContain("fontcolor=white@0.3");
    expect(filter).toContain("x='12+(w-tw-24)*mod(floor(t/3)*37+5,101)/100'");
    expect(filter).toContain("y='12+(h-th-24)*mod(floor(t/3)*61+90,101)/100'");
  });

  it("refuses text or font paths that could break out of the filter", () => {
    expect(() =>
      watermarkFilter({ text: "a'b", height: 720, seeds, fontFile: font }),
    ).toThrow();
    expect(() =>
      watermarkFilter({ text: "ok", height: 720, seeds, fontFile: "/x:y" }),
    ).toThrow();
  });
});

describe("pieceEncodeArgs", () => {
  const args = (mode: "normal" | "fast", height = 720) =>
    pieceEncodeArgs({ mode, height, text: "4D11 X", seeds, fontFile: font });
  const after = (list: string[], flag: string) => list[list.indexOf(flag) + 1];

  it("uses the agreed encoder settings per mode", () => {
    expect(after(args("normal"), "-preset")).toBe("veryfast");
    expect(after(args("normal"), "-crf")).toBe("23");
    expect(after(args("fast"), "-preset")).toBe("ultrafast");
    expect(after(args("fast"), "-crf")).toBe("28");
  });

  it("keeps stored timestamps and writes fMP4 for MSE", () => {
    const list = args("normal");
    expect(list).toContain("-copyts");
    expect(after(list, "-avoid_negative_ts")).toBe("disabled");
    expect(after(list, "-movflags")).toBe(
      "frag_keyframe+empty_moov+delay_moov+default_base_moof+frag_discont+negative_cts_offsets",
    );
    expect(after(list, "-c:a")).toBe("copy");
    expect(after(list, "-level:v")).toBe("4.2");
    expect(list.at(-1)).toBe("pipe:1");
    expect(after(list, "-i")).toBe("pipe:0");
  });

  it("gives 1080p two threads and smaller sizes one", () => {
    expect(encoderThreads(1080)).toBe(2);
    expect(encoderThreads(720)).toBe(1);
    for (const [height, threads] of [
      [1080, "2"],
      [720, "1"],
    ] as const) {
      const list = args("normal", height);
      // Decoder: the -threads before -i; encoder: the one after -c:v.
      const input = list.indexOf("-i");
      const encoder = list.indexOf("-c:v");
      expect(list.indexOf("-threads")).toBeLessThan(input);
      expect(after(list, "-threads")).toBe(threads);
      expect(list.indexOf("-threads", encoder)).toBeGreaterThan(encoder);
      expect(list[list.indexOf("-threads", encoder) + 1]).toBe(threads);
      expect(list.filter((a) => a === "-threads")).toHaveLength(2);
      expect(after(list, "-filter_threads")).toBe("1");
    }
  });

  it("cuts a clip's piece exactly, re-encoding the sound only then", () => {
    const cut = (from: number | null, to: number | null, hasAudio = true) =>
      pieceEncodeArgs({
        mode: "normal",
        height: 720,
        text: "4D11 X",
        seeds,
        fontFile: font,
        cut: { from, to, hasAudio },
      });
    const first = cut(8.9568, null);
    // 1 ms early, so a frame right at the cut isn't lost to rounding.
    expect(after(first, "-vf")).toMatch(/^trim=start=8\.955800,drawtext=/);
    expect(after(first, "-af")).toBe("atrim=start=8.955800");
    expect(after(first, "-c:a")).toBe("aac");
    expect(first).not.toContain("aac_adtstoasc");
    expect(first).toContain("-copyts");

    const both = cut(8.5, 10, true);
    expect(after(both, "-vf")).toMatch(/^trim=start=8\.499000:end=9\.999000,/);
    expect(after(both, "-af")).toBe("atrim=start=8.499000:end=9.999000");

    const silent = cut(null, 20.25, false);
    expect(after(silent, "-vf")).toMatch(/^trim=end=20\.249000,/);
    expect(silent).not.toContain("-af");
    expect(silent).not.toContain("-c:a");

    // No cut: the sound is copied as before.
    const whole = cut(null, null);
    expect(after(whole, "-vf")).toMatch(/^drawtext=/);
    expect(after(whole, "-c:a")).toBe("copy");
    expect(() => cut(-1, null)).toThrow();
    expect(() => cut(Number.NaN, null)).toThrow();
  });

  it("puts the invisible mark after the cut and before the text", () => {
    const mark =
      "split[fm_a][fm_b];[fm_b]null[fm_p];[fm_a][fm_p]blend=all_mode=grainmerge";
    const list = pieceEncodeArgs({
      mode: "normal",
      height: 720,
      text: "4D11 X",
      seeds,
      fontFile: font,
      mark,
      cut: { from: 8.5, to: null, hasAudio: true },
    });
    expect(after(list, "-vf")).toMatch(
      /^trim=start=8\.499000,split\[fm_a\]\[fm_b\];.*grainmerge,drawtext=/,
    );
    const plain = pieceEncodeArgs({
      mode: "normal",
      height: 720,
      text: "4D11 X",
      seeds,
      fontFile: font,
      mark: null,
    });
    expect(after(plain, "-vf")).toMatch(/^drawtext=/);
  });

  it("names the codecs MSE is asked for", () => {
    expect(pieceMimeType(true)).toBe(
      'video/mp4; codecs="avc1.64002a,mp4a.40.2"',
    );
    expect(pieceMimeType(false)).toBe('video/mp4; codecs="avc1.64002a"');
  });
});
