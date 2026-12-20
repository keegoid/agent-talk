/**
 * The mouth: agent-voice speech, with nothing done at import (no signal handlers, no temp folders), so setup can
 * use the same calls as the talk loop without losing Ctrl-C at its prompts. talk.ts re-exports these with the
 * persona's voice as the default.
 */
import { wavFile } from "./ptt.ts";

const MOUTH = process.env.AGENT_TALK_MOUTH ?? "http://127.0.0.1:8880";

/** Speak one sentence: returns the WAV bytes and how long synthesis took. */
export async function synthesize(text: string, retried = false, voice: string, signal?: AbortSignal): Promise<{ wav: Uint8Array; ms: number }> {
  const t0 = performance.now();
  const r = await fetch(`${MOUTH}/v1/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen3-tts", input: text, voice, response_format: "wav" }), signal,
  });
  if (!r.ok) {
    const detail = await r.text();
    // One rare bad sample (cut short or overlong) is worth one more try; a second failure is reported.
    if (r.status >= 500 && !retried) return synthesize(text, true, voice, signal);
    throw new Error(`mouth ${r.status}: ${detail}`);
  }
  return { wav: new Uint8Array(await r.arrayBuffer()), ms: performance.now() - t0 };
}

/** 16-bit PCM from a WAV file, read from its chunks rather than a fixed 44-byte header. */
export type Clip = { rate: number; channels: number; pcm: Uint8Array };
export function wavClip(bytes: Uint8Array): Clip {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let rate = 0, channels = 0, bits = 0, encoding = 0;
  for (let o = 12; o + 8 <= bytes.length;) {
    const id = tag(o), n = v.getUint32(o + 4, true);
    if (id === "fmt ") {
      if (n < 16 || o + 8 + n > bytes.length) throw new Error("WAV fmt chunk is cut short");
      encoding = v.getUint16(o + 8, true);
      // Extensible: the real encoding is the first two bytes of the subformat GUID (1 = PCM).
      if (encoding === 0xfffe) encoding = n >= 40 ? v.getUint16(o + 8 + 24, true) : 0; channels = v.getUint16(o + 10, true); rate = v.getUint32(o + 12, true); bits = v.getUint16(o + 22, true); }
    if (id === "data") {
      // Only plain 16-bit PCM (format 1, or extensible with a PCM subformat); anything else is compressed or float.
      if (encoding !== 1 || bits !== 16 || !rate || !channels)
        throw new Error(`unsupported WAV: format ${encoding}, ${bits}-bit, ${rate} Hz, ${channels} ch`);
      return { rate, channels, pcm: bytes.subarray(o + 8, Math.min(bytes.length, o + 8 + n)) };
    }
    o += 8 + n + (n & 1);
  }
  throw new Error("WAV has no data chunk");
}

/** Cut streaming text into speakable sentences; returns [complete sentences, remainder]. */
export function cutSentences(buffer: string): [string[], string] {
  const out: string[] = [];
  let rest = buffer;
  const re = /^[\s\S]*?[.!?…]["')\]*_]*\s+/;
  for (let m = rest.match(re); m; m = rest.match(re)) {
    const sentence = m[0].trim();
    if (sentence.length >= 12 || out.length > 0) out.push(sentence);
    else { // too short to say alone ("Yes."): keep it with the next sentence
      const next = rest.slice(m[0].length).match(re);
      if (!next) break;
      out.push(`${sentence} ${next[0].trim()}`);
      rest = rest.slice(m[0].length + next[0].length);
      continue;
    }
    rest = rest.slice(m[0].length);
  }
  return [out, rest];
}

/**
 * A whole reply in one voice call. A long single call is occasionally refused (agent-voice judged a 57-word
 * reply "suspiciously short audio" twice), so then the reply is made sentence by sentence and joined: a few
 * voice shifts beat losing the reply. Mono 16-bit, as agent-voice speaks.
 */
/** `signal` bounds the whole reply, retries and sentence-by-sentence fallback included. */
export async function synthesizeReply(text: string, voice: string, signal?: AbortSignal): Promise<{ wav: Uint8Array; ms: number }> {
  try { return await synthesize(text, false, voice, signal); } catch (e) {
    // Only agent-voice's refusal of a bad sample ("suspiciously short/long audio", a 502) is worth splitting; a dead
    // mouth, a gateway error or a bad request fails at once rather than multiplying calls.
    if (signal?.aborted || !/mouth 502: .*suspiciously (short|long)/.test(String(e))) throw e;
    const [done, rest] = cutSentences(text + " ");
    const parts = [...done, rest].map(s => s.trim()).filter(Boolean);
    if (parts.length < 2) throw e;
    console.error(`      mouth: whole reply refused (${String(e).slice(0, 100)}); speaking it sentence by sentence`);
    const t0 = performance.now();
    const clips: Clip[] = [];
    for (const p of parts) {
      if (signal?.aborted) throw signal.reason;
      try { clips.push(wavClip((await synthesize(p, false, voice, signal)).wav)); }
      catch (err) { console.error(`      mouth: skipped "${p.slice(0, 60)}": ${String(err).slice(0, 100)}`); } // the rest still plays
    }
    if (!clips.length || clips.some(c => c.channels !== 1 || c.rate !== clips[0]!.rate)) throw e;
    const pcm = new Uint8Array(clips.reduce((n, c) => n + c.pcm.length, 0));
    let off = 0; for (const c of clips) { pcm.set(c.pcm, off); off += c.pcm.length; }
    return { wav: wavFile(pcm, clips[0]!.rate), ms: performance.now() - t0 };
  }
}
