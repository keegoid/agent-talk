import { afterEach, expect, test } from "bun:test";
import { clipSeconds, cutSentences, deltas, synthesize, wavClip } from "./talk.ts";
import { wavFile } from "./ptt.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const realFetch = globalThis.fetch;
function mockFetch(handler: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  globalThis.fetch = Object.assign(handler, { preconnect: () => {} });
}
afterEach(() => { globalThis.fetch = realFetch; });

test("streamed replies preserve UTF-8 split across reads and skip malformed events", async () => {
  const bytes = new TextEncoder().encode('data: bad\ndata: {"choices":[{"delta":{"content":"café"}}]}\n\ndata: [DONE]\n');
  const split = bytes.indexOf(0xc3) + 1;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(bytes.slice(0, split));
      controller.enqueue(bytes.slice(split));
      controller.close();
    },
  });
  const chunks = [];
  for await (const chunk of deltas(body)) chunks.push(chunk);
  expect(chunks).toEqual(["café"]);
});

test("sentence boundaries preserve unfinished text and join a short opening", () => {
  expect(cutSentences("Yes.  ")).toEqual([[], "Yes.  "]);
  expect(cutSentences('Yes.  "That works!"\nNext')).toEqual([['Yes. "That works!"'], "Next"]);
});

test("one bad sample from the mouth is retried once, a second failure is reported", async () => {
  let calls = 0;
  mockFetch(async () => {
    calls++;
    return calls === 1 ? new Response("{\"detail\":\"suspiciously short\"}", { status: 502 }) : new Response(new Uint8Array([82, 73, 70, 70]));
  });
  const ok = await synthesize("Hello there.");
  expect(calls).toBe(2);
  expect(ok.wav).toEqual(new Uint8Array([82, 73, 70, 70]));

  calls = 0;
  mockFetch(async () => { calls++; return new Response("nope", { status: 502 }); });
  await expect(synthesize("Hello there.")).rejects.toThrow("mouth 502");
  expect(calls).toBe(2);

  calls = 0;
  mockFetch(async () => { calls++; return new Response("bad voice", { status: 400 }); });
  await expect(synthesize("Hello there.")).rejects.toThrow("mouth 400");
  expect(calls).toBe(1);
});

test("wavClip reads PCM from the chunks, not a fixed header, and knows its length", () => {
  const pcm = new Uint8Array(24000 * 2).fill(7);                   // one second at 24 kHz mono
  const plain = wavClip(wavFile(pcm, 24000));
  expect(plain.rate).toBe(24000);
  expect(plain.channels).toBe(1);
  expect(plain.pcm).toEqual(pcm);
  expect(clipSeconds(plain)).toBe(1);
  // A LIST chunk before data (as some writers add) must be skipped, not played as noise.
  const w = wavFile(pcm, 24000), list = new Uint8Array([..."LIST"].map(c => c.charCodeAt(0)).concat([4, 0, 0, 0, 1, 2, 3, 4]));
  const withList = new Uint8Array([...w.subarray(0, 36), ...list, ...w.subarray(36)]);
  expect(wavClip(withList).pcm).toEqual(pcm);
  expect(() => wavClip(new Uint8Array(8))).toThrow();
  const float = wavFile(pcm, 24000); new DataView(float.buffer).setUint16(20, 3, true);   // format 3: IEEE float, not 16-bit PCM
  expect(() => wavClip(float)).toThrow(/format 3/);
  const cut = wavFile(pcm, 24000); new DataView(cut.buffer).setUint32(16, 8, true);        // fmt chunk too short to hold its fields
  expect(() => wavClip(cut)).toThrow(/cut short/);
});

test("the Talk pacing note rides on the newest user turn only, and never enters the stored history", async () => {
  const { qwenStream } = await import("./talk.ts");
  let sent: any;
  mockFetch(async (_u, init) => {
    sent = JSON.parse(String(init?.body));
    return new Response("data: [DONE]\n\n");
  });
  const history = [{ role: "user" as const, content: "Hi." }, { role: "assistant" as const, content: "Hey." }, { role: "user" as const, content: "Just testing." }];
  const before = JSON.stringify(history);
  for await (const _ of await qwenStream("m", "sys", history)) { /* drain */ }
  expect(JSON.stringify(history)).toBe(before);                                         // stored history untouched
  expect(sent.messages[0]).toEqual({ role: "system", content: "sys" });
  expect(sent.messages.at(-1).content).toStartWith("Just testing.\n\n[Reply to what");   // note on the newest turn
  expect(sent.messages.slice(1, -1)).toEqual(history.slice(0, -1));                     // earlier turns sent as they are
  await (async () => { for await (const _ of await qwenStream("m", "sys", history.slice(0, 2))) { /* drain */ } })();
  expect(sent.messages.at(-1)).toEqual({ role: "assistant", content: "Hey." });          // no user turn last: no note
});

test("the speaker survives a pause between sentences (sox once took the pause as end of input and dropped the next one)", async () => {
  const { speaker } = await import("./talk.ts");
  const s = speaker();
  const silent = (sec: number) => ({ rate: 24000, channels: 1, pcm: new Uint8Array(Math.round(24000 * 2 * sec)) });
  // Only players this test process started, so another sox on the machine cannot change the count.
  const players = () => Bun.spawnSync(["pgrep", "-P", String(process.pid), "-f", "^play -q --buffer"]).stdout.toString().trim().split("\n").filter(Boolean);
  try {
    expect(await s.play(silent(0.2))).toBe(true);
    const first = players();
    expect(first).toHaveLength(1);                                    // exactly one player, so an empty match cannot pass
    await Bun.sleep(800);                                            // longer than the clip: the old pipe player quit here
    expect(players()).toEqual(first);
    expect(await s.play(silent(0.2))).toBe(true);
    expect(players()).toEqual(first);                                // the same player played the next sentence
  } finally { s.stop(); }
}, 10_000);

test("the speaker plays every clip to its last sample, frame-aligned, even with an odd channel count", async () => {
  const { speaker, playArgs, TAIL_PAD } = await import("./talk.ts");
  const dir = mkdtempSync(join(tmpdir(), "at-tail-")), out = join(dir, "out.raw");
  // The real speaker and its real writes, with sox sending raw audio to a file instead of the speakers.
  const s = speaker((c, src) => ["sox", ...playArgs(c, src).slice(1), "-t", "raw", out]);
  try {
    for (const channels of [1, 3]) {
      const frame = 2 * channels;
      const clip = (byte: number) => ({ rate: 24000, channels, pcm: new Uint8Array(Math.floor(31_200 / frame) * frame).fill(byte) });
      expect(await s.play(clip(7))).toBe(true);
      expect(await s.play(clip(9))).toBe(true);
      await Bun.sleep(300);
      const got = new Uint8Array(await Bun.file(out).arrayBuffer());
      const n = clip(7).pcm.length, pad = Math.ceil(TAIL_PAD / frame) * frame;
      expect(got.length).toBeGreaterThanOrEqual(2 * n + pad);              // both clips came out, nothing held back
      expect(got.subarray(0, n).every(b => b === 7)).toBe(true);          // first clip intact
      expect(got.subarray(n + pad, 2 * n + pad).every(b => b === 9)).toBe(true); // second clip starts on a frame boundary
      s.stop(); await Bun.sleep(100);
    }
  } finally { s.stop(); rmSync(dir, { recursive: true, force: true }); }
}, 15_000);

test("a refused whole reply is spoken sentence by sentence and joined, never lost", async () => {
  const { synthesizeReply } = await import("./talk.ts");
  const calls: string[] = [];
  mockFetch(async (_u, init) => {
    const { input } = JSON.parse(String(init?.body));
    calls.push(input);
    if (input.split(" ").length > 6) return new Response('{"detail":"suspiciously short"}', { status: 502 });
    return new Response(wavFile(new Uint8Array(24000 * 2 * 0.5), 24000));            // 0.5 s per sentence
  });
  const r = await synthesizeReply("The rain came down hard. The roof held. Nobody slept.");
  expect(calls.slice(0, 2).every(c => c.startsWith("The rain came down hard. The roof"))).toBe(true); // whole, retried once
  expect(calls.slice(2)).toEqual(["The rain came down hard.", "The roof held.", "Nobody slept."]);
  expect(clipSeconds(wavClip(r.wav))).toBeCloseTo(1.5, 2);            // all three joined
});

test("the fallback keeps the sentences that work, and never splits a reply the mouth did not refuse", async () => {
  const { synthesizeReply } = await import("./talk.ts");
  const calls: string[] = [];
  mockFetch(async (_u, init) => {
    const { input } = JSON.parse(String(init?.body));
    calls.push(input);
    if (input.split(" ").length > 6 || input === "The roof held.") return new Response('{"detail":"suspiciously short"}', { status: 502 });
    return new Response(wavFile(new Uint8Array(24000 * 2 * 0.5), 24000));
  });
  const r = await synthesizeReply("The rain came down hard. The roof held. Nobody slept.");
  expect(clipSeconds(wavClip(r.wav))).toBeCloseTo(1.0, 2);             // two of three sentences, not silence

  calls.length = 0;
  mockFetch(async () => { calls.push("x"); return new Response("bad voice", { status: 400 }); });
  await expect(synthesizeReply("The rain came down hard. The roof held. Nobody slept.")).rejects.toThrow("mouth 400");
  expect(calls).toHaveLength(1);                                          // not a refused sample: no split, no extra calls

  calls.length = 0;
  mockFetch(async () => { calls.push("x"); return new Response("Bad Gateway", { status: 502 }); });
  await expect(synthesizeReply("The rain came down hard. The roof held. Nobody slept.")).rejects.toThrow("mouth 502");
  expect(calls).toHaveLength(2);                                          // a gateway 502 is retried once, never split
});

test("a speech deadline stops the whole reply, retries and sentence fallback included", async () => {
  const { synthesizeReply } = require("./mouth.ts");
  const real = globalThis.fetch;
  let calls = 0;
  mockFetch((_, init) => { calls++; return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))); });
  try {
    const t0 = performance.now();
    await expect(synthesizeReply("One sentence here. And another one there.", "v", AbortSignal.timeout(50))).rejects.toThrow();
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(calls).toBe(1);
  } finally { globalThis.fetch = real; }
});
