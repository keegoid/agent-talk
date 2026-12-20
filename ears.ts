import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { servedModel } from "./brain.ts";
import { HOME } from "./config.ts";
import { wavClip } from "./mouth.ts";

/** An explicitly configured legacy ears URL continues to mean mlx-vlm.
 * Never infer a microphone destination from a custom speech output URL. */
export function earsConfig(env: Record<string, string | undefined>) {
  const backend = env.AGENT_TALK_STT ?? (env.AGENT_TALK_EARS ? "lfm3" : "whisper");
  if (backend !== "whisper" && backend !== "lfm3")
    throw new Error("AGENT_TALK_STT must be whisper or lfm3");
  const whisper = backend === "whisper";
  const url = (env.AGENT_TALK_EARS || (whisper ? "http://127.0.0.1:8880" : "http://127.0.0.1:8890")).replace(/\/+$/, "");
  const health = url + (whisper ? "/v1/health" : "/v1/models");
  const hint = whisper ? "install or update agent-voice with support for /v1/audio/turns" : "run ./serve-ears.sh";
  return { backend, url, health, hint };
}

export const ears = earsConfig(process.env);

export async function earsReady(config = ears): Promise<boolean> {
  try {
    const r = await fetch(config.health, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!r.ok) return false;
    return config.backend === "lfm3" ||
      (await r.json() as { stt_turn_format?: string }).stt_turn_format === "pcm_s16le_16000_mono";
  } catch { return false; }
}

export async function earsModel(): Promise<string> {
  if (ears.backend === "whisper") return "whisper";
  const loaded = await servedModel(ears.url).catch(() => null);
  if (loaded) return loaded;
  const root = join(HOME, ".cache/huggingface/hub/models--LiquidAI--LFM3-Omni-2B-MLX-4bit/snapshots");
  const snap = existsSync(root) ? readdirSync(root).filter(n => !n.startsWith(".")).sort()[0] : undefined;
  if (!snap) throw new Error(`no ears model in ${root}: run setup with AGENT_TALK_STT=lfm3`);
  return join(root, snap) + "/";
}

/** One configured destination per recording. Never retry audio against another backend. */
export async function transcribe(wav: Uint8Array, model: string, signal?: AbortSignal, config = ears): Promise<string> {
  const timeout = AbortSignal.timeout(180_000);
  const options = { method: "POST", redirect: "error" as const, signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
  if (config.backend === "whisper") {
    const { rate, channels, pcm } = wavClip(wav);
    if (rate !== 16000 || channels !== 1 || !pcm.length || pcm.length % 2)
      throw new Error("Expected 16 kHz mono PCM for agent-voice");
    const r = await fetch(config.url + "/v1/audio/turns", {
      ...options, headers: { "content-type": "audio/pcm" }, body: pcm,
    });
    if (!r.ok) throw new Error(`Whisper transcription failed (HTTP ${r.status})`);
    const { text } = await r.json() as { text?: unknown };
    if (typeof text !== "string") throw new Error("Missing transcript from agent-voice");
    return text.trim();
  }

  const data = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString("base64");
  const r = await fetch(config.url + "/v1/chat/completions", {
    ...options, headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model, temperature: 0, max_tokens: 300,
      messages: [
        { role: "system", content: "Perform ASR in English." },
        { role: "user", content: [{ type: "input_audio", input_audio: { data, format: "wav" } }] },
      ],
    }),
  });
  if (!r.ok) throw new Error(`LFM3 transcription failed (HTTP ${r.status})`);
  const result = await r.json() as { choices?: { message?: { content?: unknown } }[] };
  const text = result.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw new Error("Missing transcript from LFM3");
  return text.trim();
}
