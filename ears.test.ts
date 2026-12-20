import { expect, test } from "bun:test";
import { earsConfig, earsReady, transcribe } from "./ears.ts";
import { wavFile } from "./ptt.ts";

const pcm = new Uint8Array([0, 128, 1, 0]);
const wav = wavFile(pcm);

test("input defaults to local Whisper even with a custom output service", () => {
  expect(earsConfig({ AGENT_TALK_MOUTH: "https://example.org" }).health).toBe("http://127.0.0.1:8880/v1/health");
  expect(earsConfig({ AGENT_TALK_STT: "lfm3" }).health).toBe("http://127.0.0.1:8890/v1/models");
  expect(() => earsConfig({ AGENT_TALK_STT: "other" })).toThrow();
});

test("Whisper checks capability and sends headerless PCM only to the selected endpoint", async () => {
  let supported = false;
  const calls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    calls.push(path);
    if (path === "/v1/health") return Response.json(supported ? { stt_turn_format: "pcm_s16le_16000_mono" } : { status: "ok" });
    if (req.headers.get("content-type") !== "audio/pcm" || !Buffer.from(await req.arrayBuffer()).equals(Buffer.from(pcm)))
      return new Response(null, { status: 400 });
    return Response.json({ text: "  local turn " });
  }});
  try {
    const cfg = earsConfig({ AGENT_TALK_STT: "whisper", AGENT_TALK_EARS: server.url.href });
    expect(await earsReady(cfg)).toBe(false);
    supported = true;
    expect(await earsReady(cfg)).toBe(true);
    expect(await transcribe(wav, "whisper", undefined, cfg)).toBe("local turn");
    await expect(transcribe(wavFile(pcm, 24000), "whisper", undefined, cfg)).rejects.toThrow();
    expect(calls).toEqual(["/v1/health", "/v1/health", "/v1/audio/turns"]);
  } finally { server.stop(true); }
});

test("legacy ears URLs keep the LFM3 chat request and complete WAV", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.text();
    if (new URL(req.url).pathname !== "/v1/chat/completions" || !body.includes("Perform ASR in English.") ||
        !body.includes(Buffer.from(wav).toString("base64")) || !body.includes('"model":"model-path"'))
      return new Response(null, { status: 400 });
    return Response.json({ choices: [{ message: { content: " transcript " } }] });
  }});
  try {
    const cfg = earsConfig({ AGENT_TALK_EARS: server.url.href });
    expect(await transcribe(wav, "model-path", undefined, cfg)).toBe("transcript");
  } finally { server.stop(true); }
});

test("a failed or cancelled turn never retries or falls back", async () => {
  let calls = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    calls++;
    return new Response("internal", { status: 503 });
  }});
  try {
    const cfg = earsConfig({ AGENT_TALK_STT: "whisper", AGENT_TALK_EARS: server.url.href });
    await expect(transcribe(wav, "whisper", undefined, cfg)).rejects.toThrow("503");
    await expect(transcribe(wav, "whisper", AbortSignal.abort(), cfg)).rejects.toThrow();
    expect(calls).toBe(1);
  } finally { server.stop(true); }
});
