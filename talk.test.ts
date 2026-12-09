import { afterEach, expect, test } from "bun:test";
import { clipSeconds, synthesize, wavClip } from "./talk.ts";
import { wavFile } from "./ptt.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("one bad sample from the mouth is retried once, a second failure is reported", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return calls === 1 ? new Response("{\"detail\":\"suspiciously short\"}", { status: 502 }) : new Response(new Uint8Array([82, 73, 70, 70]));
  }) as typeof fetch;
  const ok = await synthesize("Hello there.");
  expect(calls).toBe(2);
  expect(ok.wav).toEqual(new Uint8Array([82, 73, 70, 70]));

  calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response("nope", { status: 502 }); }) as typeof fetch;
  await expect(synthesize("Hello there.")).rejects.toThrow("mouth 502");
  expect(calls).toBe(2);

  calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response("bad voice", { status: 400 }); }) as typeof fetch;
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
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body));
    return new Response("data: [DONE]\n\n");
  }) as typeof fetch;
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

test("sox plays a clip to its last sample: nothing is held back waiting for a block to fill", async () => {
  const { playArgs, TAIL_PAD } = await import("./talk.ts");
  const { open } = await import("node:fs/promises");
  const dir = mkdtempSync(join(tmpdir(), "at-tail-")), fifo = join(dir, "t.fifo");
  Bun.spawnSync(["mkfifo", fifo]);
  // The player's own arguments, with sox writing raw audio to a pipe instead of the speakers, so it can be counted.
  const p = Bun.spawn(["sox", ...playArgs({ rate: 24000, channels: 1 }, fifo).slice(1), "-t", "raw", "-"], { stdout: "pipe", stderr: "ignore" });
  try {
    const fh = await open(fifo, "w");
    let out = 0;
    void (async () => { for await (const c of p.stdout) out += c.length; })();
    const clip = new Uint8Array(62_400).fill(1);                     // 1.3 s, not a multiple of any block size
    await fh.write(new Uint8Array([...clip, ...new Uint8Array(TAIL_PAD)]));
    await Bun.sleep(600);
    expect(out).toBeGreaterThanOrEqual(clip.length);                 // every sample of the clip itself came out
    await fh.close();
  } finally { p.kill(); rmSync(dir, { recursive: true, force: true }); }
}, 10_000);
