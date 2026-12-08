import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { soundsUnfinished, synthesize, WORK } from "./talk.ts";

test("a turn that trails off keeps listening; a finished one does not", () => {
  for (const t of ["The...", "The…", "So I was thinking,", "and then —", "What about the", "\"The...\""]) expect(soundsUnfinished(t)).toBe(true);
  for (const t of ["", "Hi.", "What time is it?", "Do it!", "He said \"no.\"", "Okay. Next one."]) expect(soundsUnfinished(t)).toBe(false);
});

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("one bad sample from the mouth is retried once, a second failure is reported", async () => {
  mkdirSync(WORK, { recursive: true }); // another test file's cleanup may have removed it
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return calls === 1 ? new Response("{\"detail\":\"suspiciously short\"}", { status: 502 }) : new Response(new Uint8Array([82, 73, 70, 70]));
  }) as typeof fetch;
  const ok = await synthesize("Hello there.", 0);
  expect(calls).toBe(2);
  expect(ok.path).toContain("say-");

  calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response("nope", { status: 502 }); }) as typeof fetch;
  await expect(synthesize("Hello there.", 1)).rejects.toThrow("mouth 502");
  expect(calls).toBe(2);

  calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response("bad voice", { status: 400 }); }) as typeof fetch;
  await expect(synthesize("Hello there.", 2)).rejects.toThrow("mouth 400");
  expect(calls).toBe(1);
});
