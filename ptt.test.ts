import { expect, test } from "bun:test";
import { parseKeys, peak, wavFile } from "./ptt.ts";

test("kitty key events: space press, repeat and release; Ctrl-C and Ctrl-D stop", () => {
  expect(parseKeys("\x1b[32u")).toEqual([{ key: "space", kind: "press" }]);
  expect(parseKeys("\x1b[32;1:2u\x1b[32;1:2u")).toEqual([{ key: "space", kind: "repeat" }, { key: "space", kind: "repeat" }]);
  expect(parseKeys("\x1b[32;1:3u")).toEqual([{ key: "space", kind: "release" }]);
  expect(parseKeys("\x1b[32;1:1u")).toEqual([{ key: "space", kind: "press" }]);
  expect(parseKeys("\x1b[99;5u")).toEqual([{ key: "interrupt", kind: "press" }]);
  expect(parseKeys("\x1b[100;5u")).toEqual([{ key: "interrupt", kind: "press" }]);
  expect(parseKeys("\x1b[32;5u")).toEqual([{ key: "other", kind: "press" }]); // ctrl+space is not talk
  expect(parseKeys("\x1b[97;1:3u")).toEqual([{ key: "other", kind: "release" }]);
  expect(parseKeys("\x1b[32;1:1;32u")).toEqual([{ key: "space", kind: "press" }]); // with associated text
});

test("plain terminals: space presses, Ctrl-C, and escape sequences skipped whole", () => {
  expect(parseKeys(" ")).toEqual([{ key: "space", kind: "press" }]);
  expect(parseKeys("\x03")).toEqual([{ key: "interrupt", kind: "press" }]);
  expect(parseKeys("\x1b[A x")).toEqual([{ key: "other", kind: "press" }, { key: "space", kind: "press" }, { key: "other", kind: "press" }]);
  expect(parseKeys("\x1b[?11u")).toEqual([{ key: "other", kind: "press" }]); // the protocol probe reply
});

test("the recording is a valid 16 kHz mono WAV, and a muted mic reads as zero", () => {
  const pcm = new Uint8Array(new Int16Array([0, 16384, -32768, 100]).buffer);
  const wav = wavFile(pcm);
  const v = new DataView(wav.buffer);
  expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
  expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe("WAVE");
  expect(v.getUint32(24, true)).toBe(16000);
  expect(v.getUint16(22, true)).toBe(1);
  expect(v.getUint32(40, true)).toBe(pcm.length);
  expect(wav.length).toBe(44 + pcm.length);
  expect(peak(pcm)).toBe(1);
  expect(peak(new Uint8Array(8))).toBe(0);
});
