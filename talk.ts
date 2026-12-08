#!/usr/bin/env bun
/**
 * agent-talk — talk out loud with your agent, fully offline.
 *
 *   ears   LFM3-Omni-2B on mlx-vlm        http://127.0.0.1:8890  (./serve-ears.sh)
 *   brain  any local OpenAI-compatible server   http://127.0.0.1:8000  (e.g. vllm-mlx or mlx_lm.server with Qwen)
 *   mouth  agent-voice Qwen3-TTS               http://127.0.0.1:8880  (persona voice, cloned from one fixed reference)
 *
 * Who is talking is persona.json (see config.ts).
 *
 *   bun talk.ts                  talk: speak, pause, the agent answers; Ctrl-C to stop
 *   bun talk.ts --selftest       one synthesized turn, no mic, with timings
 *   bun talk.ts --brain claude   think with Claude Code (Opus) or codex (GPT Sol) instead of the local Qwen;
 *                                ears and mouth stay local, the words go to that cloud agent
 *
 * The brain streams; each finished sentence goes to the mouth at once and plays in order,
 * so the agent starts talking before the reply is fully written.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { brainMissing, runAgent } from "./brains.ts";
import { PERSONA, personalityText } from "./config.ts";

export const EARS = process.env.AGENT_TALK_EARS ?? "http://127.0.0.1:8890";
export const BRAIN = process.env.AGENT_TALK_BRAIN ?? "http://127.0.0.1:8000";
export const MOUTH = process.env.AGENT_TALK_MOUTH ?? "http://127.0.0.1:8880";
const HOME = homedir();
export const WORK = mkdtempSync(join(tmpdir(), "agent-talk-"));
// Recordings and replies are private: remove them when the process ends, Ctrl-C included.
process.on("exit", () => rmSync(WORK, { recursive: true, force: true }));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(0));
const PAUSE_SECONDS = process.env.AGENT_TALK_PAUSE ?? "1.2"; // silence that ends a turn
/** A turn that sounds cut off keeps listening, up to this many more stretches of speech. */
const MAX_CONTINUATIONS = 3;

/** Did the speaker stop mid-thought? Trailing "...", a dash or comma, or no closing punctuation. */
export function soundsUnfinished(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/(\.\.\.|…|[,;:\-–—])["”')]*$/.test(t)) return true;
  return !/[.?!]["”')]*$/.test(t);
}

export function earsModel(): string {
  const root = join(HOME, ".cache/huggingface/hub/models--LiquidAI--LFM3-Omni-2B-MLX-4bit/snapshots");
  const snap = Bun.spawnSync(["ls", root]).stdout.toString().trim().split("\n")[0];
  return join(root, snap) + "/";
}

export const SYSTEM = `${personalityText()}

You are talking out loud with ${PERSONA.user}, face to face. This is a spoken conversation:
- Answer in one to three short sentences unless asked for more.
- Plain speech only: no markdown, lists, emoji, code, or stage directions.
- No identity line and no closer line here; just talk.`;

export async function brainModel(): Promise<string> {
  const r = await fetch(`${BRAIN}/v1/models`);
  return (await r.json()).data[0].id;
}

export async function transcribe(wav: string, model: string): Promise<string> {
  const data = Buffer.from(readFileSync(wav)).toString("base64");
  const r = await fetch(`${EARS}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model, temperature: 0, max_tokens: 300,
      messages: [
        { role: "system", content: "Perform ASR in English." },
        { role: "user", content: [{ type: "input_audio", input_audio: { data, format: "wav" } }] },
      ],
    }),
  });
  if (!r.ok) throw new Error(`ears ${r.status}: ${await r.text()}`);
  return String((await r.json()).choices[0].message.content ?? "").trim();
}

/**
 * The persona's voice: agent-voice clones one fixed reference recording for it
 * (~/.agent-voice/voices/<voice>.wav, made by agent-voice-setup), so every call is the same person.
 */
export const VOICE_NAME = process.env.AGENT_TALK_VOICE ?? PERSONA.voice;
/** Whether agent-voice clones the voice (steady) or re-designs it per call; read once at startup. */
export let voiceNote = () => "voice: unknown";
export async function checkVoice() {
  try {
    const h = await (await fetch(`${MOUTH}/v1/health`)).json() as { cloned_voices?: string[] };
    const steady = (h.cloned_voices ?? []).includes(VOICE_NAME);
    voiceNote = () => steady ? `voice: ${VOICE_NAME} (cloned, steady)`
      : `voice: ${VOICE_NAME} re-designed per call — run agent-voice-setup for the steady cloned voice`;
  } catch { /* preflight already named a dead mouth */ }
}

/** Speak one sentence: returns the wav path and how long synthesis took. */
export async function synthesize(text: string, n: number, retried = false): Promise<{ path: string; ms: number }> {
  const t0 = performance.now();
  const r = await fetch(`${MOUTH}/v1/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen3-tts", input: text, voice: VOICE_NAME, response_format: "wav" }),
  });
  if (!r.ok) {
    const detail = await r.text();
    // One rare bad sample (cut short or overlong) is worth one more try; a second failure is reported.
    if (r.status >= 500 && !retried) return synthesize(text, n, true);
    throw new Error(`mouth ${r.status}: ${detail}`);
  }
  const path = join(WORK, `say-${crypto.randomUUID()}-${n}.wav`);
  writeFileSync(path, Buffer.from(await r.arrayBuffer()));
  return { path, ms: performance.now() - t0 };
}

function audioSeconds(path: string): number {
  const out = Bun.spawnSync(["afinfo", path]).stdout.toString();
  return Number(out.match(/estimated duration: ([\d.]+)/)?.[1] ?? 0);
}

/** Cut streaming text into speakable sentences; returns [complete sentences, remainder]. */
export function cutSentences(buffer: string): [string[], string] {
  const out: string[] = [];
  let rest = buffer;
  const re = /^([\s\S]*?[.!?…]["')\]]?)(\s+)/;
  for (let m = rest.match(re); m; m = rest.match(re)) {
    if (m[1].trim().length >= 12 || out.length > 0) out.push(m[1].trim());
    else { // too short to say alone ("Yes."): keep it with the next sentence
      const next = rest.slice(m[0].length).match(re);
      if (!next) break;
      out.push(`${m[1].trim()} ${next[1].trim()}`);
      rest = rest.slice(m[0].length + next[0].length);
      continue;
    }
    rest = rest.slice(m[0].length);
  }
  return [out, rest];
}

/** Text deltas from an OpenAI-style SSE stream; lines split across chunks are joined, bad lines skipped. */
export async function* deltas(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (let c = await reader.read(); !c.done; c = await reader.read()) {
    buf += c.value;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
      try {
        const d = JSON.parse(line.slice(6)).choices?.[0]?.delta?.content;
        if (d) yield String(d);
      } catch { /* a malformed event is skipped, never fatal */ }
    }
  }
}

export type SpeechItem = { text: string; cue?: string };
/**
 * Every Qwen3-TTS call re-designs the voice from its description, so each call can sound a little
 * different. Speak with as few calls as possible: the first sentence goes alone (fast first audio),
 * then each later call takes everything queued so far in one piece. Cues are pre-made clips played in order.
 */
export function speechQueue(speak: (text: string) => Promise<void>, play: (item: SpeechItem) => void = () => {}) {
  const queue: SpeechItem[] = [];
  let running: Promise<void> | null = null;
  // `running` is set before the loop starts: a queue holding only cues finishes synchronously, and
  // assigning afterwards left it looking busy forever (the 2026-12-08 Work-mode hang after "One sec.").
  const kick = () => {
    if (running) return;
    let settle!: () => void;
    running = new Promise<void>(r => (settle = r));
    void (async () => {
      try {
        while (queue.length) {
          if (queue[0].cue) { play(queue.shift()!); continue; }
          let k = 0;
          while (k < queue.length && !queue[k].cue) k++;
          const text = queue.splice(0, k).map(x => x.text).join(" ");
          try { await speak(text); } catch (e) { console.error(`mouth: ${e}`); }
        }
      } finally {
        running = null;
        settle();
        if (queue.length) kick();
      }
    })();
  };
  return {
    push(item: SpeechItem) { queue.push(item); kick(); },
    async drain() { while (running) await running; },
  };
}

export function forSpeech(text: string): string {
  return text.replace(/[*_`#>~]/g, "").replace(/\p{Extended_Pictographic}/gu, "").replace(/\s+/g, " ").trim();
}

type Turn = { role: "user" | "assistant"; content: string };
const history: Turn[] = [];

/** --brain claude|codex: a cloud agent thinks; anything else is the local Qwen. */
const ARG_BRAIN = process.argv.includes("--brain") ? process.argv[process.argv.indexOf("--brain") + 1] : "qwen";
export const MAC_BRAIN: "qwen" | "claude" | "codex" = ARG_BRAIN === "claude" || ARG_BRAIN === "codex" ? ARG_BRAIN : "qwen";
const MAC_SESSION = crypto.randomUUID();
const SPOKEN_RULES = `This conversation is spoken out loud with ${PERSONA.user} at this Mac. Answer in one to three short, plain spoken sentences: no markdown, lists, code, emoji, identity line, or closer line. Check anything about this Mac with a tool before answering.`;

/** Text deltas from a cloud agent turn (Claude Code or Codex), tool steps printed as they start. */
async function* agentDeltas(heard: string): AsyncGenerator<string> {
  const ctl = new AbortController();
  for await (const ev of runAgent(MAC_BRAIN as "claude" | "codex", heard, MAC_SESSION, SPOKEN_RULES, ctl.signal)) {
    if (ev.type === "delta") yield ev.text;
    else if (ev.type === "tool") console.log(`      ⚙ ${ev.tool}: ${ev.preview.slice(0, 120)}`);
    else if (ev.failed) console.error(`      ${MAC_BRAIN} turn failed`);
  }
}

async function turn(heard: string, brainId: string, tEnd: number, tStt0: number, tStt: number) {
  console.log(`\nyou:  ${heard}`);
  if (!heard) return;
  history.push({ role: "user", content: heard });

  let stream: AsyncGenerator<string>;
  if (MAC_BRAIN === "qwen") {
    const r = await fetch(`${BRAIN}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: brainId, stream: true, temperature: 0.8, max_tokens: 400,
        messages: [{ role: "system", content: SYSTEM }, ...history.slice(-20)],
      }),
    });
    if (!r.ok || !r.body) throw new Error(`brain ${r.status}`);
    stream = deltas(r.body);
  } else stream = agentDeltas(heard);

  const speaking: Promise<{ path: string; ms: number }>[] = [];
  let tFirstToken = 0, tFirstSentence = 0, tFirstAudio = 0, ttsMs = 0, audioS = 0;
  let pending = "", reply = "";
  let done = false;
  const player = (async () => {
    for (let i = 0; ; i++) {
      while (i >= speaking.length) { if (done) return; await Bun.sleep(10); }
      let job: { path: string; ms: number };
      try { job = await speaking[i]; } catch { continue; } // already reported by the mouth queue; keep talking
      const { path, ms } = job;
      ttsMs += ms; audioS += audioSeconds(path);
      if (!tFirstAudio) tFirstAudio = performance.now();
      await Bun.spawn(["afplay", path]).exited;
    }
  })();
  // One voice model, as few calls as possible; the next batch synthesizes while this one plays.
  const mouth = speechQueue(async text => { const job = synthesize(text, speaking.length); speaking.push(job); await job; });
  const say = (s: string) => { const t = forSpeech(s.split("🗣️")[0]); if (t && !isIdentityLine(t)) mouth.push({ text: t }); };

  {
    for await (const delta of stream) {
      if (!tFirstToken) tFirstToken = performance.now();
      reply += delta; pending += delta;
      const [sentences, rest] = cutSentences(pending);
      pending = rest;
      for (const s of sentences) { if (!tFirstSentence) tFirstSentence = performance.now(); say(s); }
    }
  }
  if (pending.trim()) { if (!tFirstSentence) tFirstSentence = performance.now(); say(pending); }
  await mouth.drain();
  done = true;
  console.log(`${PERSONA.name.toLowerCase()}:  ${reply.trim()}`);
  await player;
  history.push({ role: "assistant", content: reply.trim() });

  const s = (t: number) => ((t - tEnd) / 1000).toFixed(2);
  console.log(
    `      timings from end of speech: heard ${s(tStt)}s (stt ${((tStt - tStt0) / 1000).toFixed(2)}s)` +
      ` · first token ${s(tFirstToken)}s · first sentence ${s(tFirstSentence)}s` +
      ` · first-audio ${s(tFirstAudio)}s · tts ${(ttsMs / 1000).toFixed(1)}s for audio ${audioS.toFixed(1)}s`,
  );
}

export async function preflight() {
  for (const [name, url] of [["ears", `${EARS}/v1/models`], ["brain", `${BRAIN}/v1/models`], ["mouth", `${MOUTH}/health`]] as const) {
    try { if (!(await fetch(url)).ok) throw 0; } catch {
      const hint = name === "ears" ? "run ./serve-ears.sh" : name === "brain" ? "start your local model server (OpenAI-compatible, port 8000)" : "install agent-voice (agent-voice-setup)";
      console.error(`${name} is not answering at ${url} — ${hint}`); process.exit(1);
    }
  }
}

/** Spoken once at startup, so the speakers are proven before anyone talks. */
export const catchphrase = () => PERSONA.catchphrase;

/** A harness's identity banner, never part of the answer ("Ada here.", "Ada on Codex here."). */
export function isIdentityLine(text: string): boolean {
  const name = PERSONA.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${name}( on [\\w .-]+)? here\\.?$`, "i").test(text.trim());
}

/** Loudest sample in one second of room sound, 0..1. All zeros means macOS is blocking the mic. */
function roomLevel(): number {
  const r = Bun.spawnSync(["rec", "-q", "-c", "1", "-r", "16000", "-n", "stat", "trim", "0", "1"]);
  const m = r.stderr.toString().match(/Maximum amplitude:\s+([\d.]+)/);
  return m ? Number(m[1]) : 0;
}

/** Start threshold in percent: comfortably above the room's noise, never absurd. */
export function thresholdFor(level: number): number {
  return Math.min(6, Math.max(0.6, Math.round(level * 100 * 2.5 * 10) / 10));
}

function micCheck(): number {
  const level = roomLevel();
  if (level < 0.0005) {
    console.error(
      "The microphone is silent (all zeros). macOS is probably blocking this terminal app.\n" +
        "Fix: System Settings → Privacy & Security → Microphone → turn on your terminal (e.g. Ghostty), then restart it.",
    );
    process.exit(1);
  }
  const threshold = thresholdFor(level);
  console.log(`mic ok: room noise peaks at ${(level * 100).toFixed(1)}%, so a turn starts above ${threshold}%`);
  return threshold;
}

function record(path: string, threshold: number): void {
  // Records from the first sound until PAUSE_SECONDS of quiet: one spoken turn.
  const t = `${threshold}%`;
  Bun.spawnSync(["rec", "-q", "-c", "1", "-r", "16000", "-b", "16", path, "silence", "1", "0.1", t, "1", PAUSE_SECONDS, t]);
}

if (import.meta.main) {
  await preflight();
  await checkVoice();
  if (MAC_BRAIN !== "qwen") {
    const why = brainMissing(MAC_BRAIN);
    if (why) { console.error(`--brain ${MAC_BRAIN}: ${why}`); process.exit(1); }
    console.log(`brain: ${MAC_BRAIN} (cloud; ears and mouth stay on this Mac)`);
  }
  const earsId = earsModel();
  const brainId = await brainModel();
  if (process.argv.includes("--selftest")) {
    const aiff = join(WORK, "q.aiff"), wav = join(WORK, "q.wav");
    const question = process.argv[process.argv.indexOf("--selftest") + 1]?.startsWith("--") === false
      ? process.argv[process.argv.indexOf("--selftest") + 1]
      : `Hey ${PERSONA.name}, it's been three days without power. Give me one honest reason to stay optimistic.`;
    Bun.spawnSync(["say", "-o", aiff, question]);
    Bun.spawnSync(["afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff, wav]);
    console.log(`said: ${question}`);
    console.log(voiceNote());
    const tEnd = performance.now();
    const heard = await transcribe(wav, earsId);
    await turn(heard, brainId, tEnd, tEnd, performance.now());
  } else {
    const threshold = micCheck();
    if (process.argv.includes("--mic-check")) process.exit(0);
    console.log(`Talk, then pause; ${PERSONA.name} answers. Ctrl-C to stop.`);
    // Greet out loud so the speakers are proven before anyone says a word.
    const hello = await synthesize(catchphrase(), 0);
    console.log(voiceNote());
    await Bun.spawn(["afplay", hello.path]).exited;
    for (let n = 0; ; n++) {
      const wav = join(WORK, `you-${n}.wav`);
      process.stdout.write("\n🎙  listening…");
      record(wav, threshold);
      let tEnd = performance.now(), tStt0 = tEnd;
      let heard = await transcribe(wav, earsId);
      // Thinking pauses end a recording; if what was said so far sounds cut off, keep listening.
      for (let more = 0; more < MAX_CONTINUATIONS && soundsUnfinished(heard); more++) {
        process.stdout.write(`\n…  ${heard}  (go on)`);
        const next = join(WORK, `you-${n}-${more + 1}.wav`);
        record(next, threshold);
        tEnd = tStt0 = performance.now();
        heard = `${heard.replace(/(\.\.\.|…)\s*$/, "")} ${await transcribe(next, earsId)}`.trim();
      }
      process.stdout.write(" got it, thinking…");
      await turn(heard, brainId, tEnd, tStt0, performance.now());
    }
  }
}
