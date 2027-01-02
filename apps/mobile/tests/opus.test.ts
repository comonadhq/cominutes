import { expect, test } from "bun:test";
import { inspectOpus } from "../src/recording/opus";
import { opusHead, opusTags, page, stream } from "./synthetic-opus";

test("complete packets and self-delimited streams have bounded sample counts", () => {
  const mono = [0xf8, 255, 254];
  for (const bytes of [
    stream([mono], opusHead(1, 8)),
    stream([[0xf8, 2, 255, 254, ...mono]], opusHead(255, 2, 2)),
    stream([[0xf1, 255, 254, 255, 254]]),
    stream([[0xf2, 2, 255, 254, 255, 254]]),
    stream([[0xf3, 194, 1, 2, 255, 254, 255, 254, 0]]),
  ])
    expect(inspectOpus(bytes)).toEqual({ serial: 1, durationMs: 20 });
  const ffmpeg = Bun.which("ffmpeg");
  if (ffmpeg) {
    const decoded = Bun.spawnSync(
      [
        ffmpeg,
        "-v",
        "error",
        "-xerror",
        "-i",
        "pipe:0",
        "-f",
        "s16le",
        "pipe:1",
      ],
      { stdin: stream([mono]) },
    );
    expect(decoded.exitCode).toBe(0);
    expect(decoded.stdout.length).toBe(1920);
  }
});

test("comment and audio continuations require matching flags and complete packets", () => {
  const tags = Buffer.concat([opusTags(), Buffer.alloc(240)]);
  const audio = Buffer.concat([
    Buffer.from([0xfb, 65, 251, 255, 254]),
    Buffer.alloc(251),
  ]);
  function continued(flags: number, end: number, packet = audio) {
    return Buffer.concat([
      page(1, 0, 2, 0, [opusHead()]),
      page(1, 1, 0, -1, [tags.subarray(0, 255)]),
      page(1, 2, 1, 0, [tags.subarray(255)]),
      page(1, 3, 0, -1, [packet.subarray(0, 255)]),
      page(1, 4, flags, end, [packet.subarray(255)]),
    ]);
  }
  expect(inspectOpus(continued(5, 960))).toEqual({ serial: 1, durationMs: 20 });
  expect(inspectOpus(continued(4, 960))).toBe("invalid-packet");
  expect(inspectOpus(continued(5, 960, audio.fill(255, 2, 3)))).toBe(
    "invalid-packet",
  );
});

test("granule positions cannot decrease across completed audio pages", () => {
  const bytes = Buffer.concat([
    page(1, 0, 2, 0, [opusHead()]),
    page(1, 1, 0, 0, [opusTags()]),
    page(1, 2, 0, 960, [Buffer.from([0xf8])]),
    page(1, 3, 4, 480, [Buffer.from([0xf8])]),
  ]);
  expect(inspectOpus(bytes)).toBe("invalid-packet");
});
