#!/usr/bin/env bun
/**
 * agent-talk — talk out loud with your agent, fully offline.
 *
 *   ears   LFM3-Omni-2B on mlx-vlm        http://127.0.0.1:8890  (./serve-ears.sh)
 *   brain  any local OpenAI-compatible server   http://127.0.0.1:8000  (e.g. vllm-mlx or mlx_lm.server with Qwen)
 *   mouth  agent-voice Qwen3-TTS               http://127.0.0.1:8880  (the persona's designed voice)
 *
 * Who is talking is persona.json (see config.ts).
 *
 *   bun talk.ts                  talk: hold space while you speak, let go to send (space again cuts the reply off);
 *                                Ctrl-C to stop
 *   bun talk.ts --selftest       one synthesized turn, no mic, with timings
 *   bun talk.ts --brain claude   think with an agent that has tools instead of the plain local Qwen: hermes (offline),
 *                                claude (Opus) or codex (GPT Sol); ears and mouth stay local, a cloud brain gets the words
 *
 * The brain streams; each finished sentence goes to the mouth at once and plays in order,
 * so the agent starts talking before the reply is fully written.
 */
import { closeSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAINS, isBrain, readLines, type BrainId } from "./brains.ts";
import { HOME, PERSONA, STATE_DIR, personalityText, type Persona } from "./config.ts";
import { openKeys, openMic, peak, wavFile } from "./ptt.ts";

const EARS = process.env.AGENT_TALK_EARS ?? "http://127.0.0.1:8890";
export const BRAIN = process.env.AGENT_TALK_BRAIN ?? "http://127.0.0.1:8000";
const MOUTH = process.env.AGENT_TALK_MOUTH ?? "http://127.0.0.1:8880";
export const WORK = mkdtempSync(join(tmpdir(), "agent-talk-"));
// Recordings and replies are private: remove them when the process ends, Ctrl-C included.
process.on("exit", () => rmSync(WORK, { recursive: true, force: true }));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(0));
/**
 * The model a server is running, from its /v1/models: the entry marked loaded when the server marks them (mlx-vlm
 * lists every cached model), else the first. Null when it lists none.
 */
async function servedModel(base: string): Promise<string | null> {
  const { data = [] } = await (await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(5000) })).json() as { data?: { id: string; loaded?: boolean }[] };
  const marked = data.some(m => "loaded" in m);
  return (marked ? data.find(m => m.loaded === true) : data[0])?.id ?? null;
}

/** The ears model, as the ears server reports it; the local Hugging Face snapshot only when it reports none loaded. */
export async function earsModel(): Promise<string> {
  // A listing that fails or is not JSON (an older server, a proxy page) falls back to the snapshot too.
  return (await servedModel(EARS).catch(() => null)) ?? earsSnapshot();
}

function earsSnapshot(): string {
  const root = join(HOME, ".cache/huggingface/hub/models--LiquidAI--LFM3-Omni-2B-MLX-4bit/snapshots");
  const snap = existsSync(root) ? readdirSync(root).filter(n => !n.startsWith(".")).sort()[0] : undefined;
  if (!snap) throw new Error(`no ears model in ${root}: run ./serve-ears.sh once to download it`);
  return join(root, snap) + "/";
}

/** The live system prompt for a persona; setup's personality preview uses the same one, so it hears what talk will say. */
export const systemFor = (p: Persona = PERSONA): string => `${personalityText(p)}

You are talking out loud with ${p.user}, face to face. This is a spoken conversation:
- Answer in one to three short sentences unless asked for more.
- Plain speech only: no markdown, lists, emoji, code, or stage directions.
- Your voice is picked separately and can sound like anyone, so never call yourself a guy, girl, man, woman, or any other gendered word.
- No identity line and no closer line here; just talk.`;

export const SYSTEM = systemFor();

/**
 * Rides on the newest turn of each Talk request (never stored in the history). The same words in the system prompt
 * did nothing against a personality that brings things up unprompted: replaying one phone chat 3 times, 6 to 8 of 21
 * replies still ended fishing for a topic. Next to the turn, 0 of 21 did.
 */
const PACING = `[Reply to what ${PERSONA.user} just said and end there. Do not ask, tell, or nudge him to say or do anything next (no "tell me...", no "let's get going", no "what's next") unless he invites it or you genuinely want to know something. Never fish for a topic, a task, or what is really on his mind.]`;

export async function brainModel(): Promise<string> {
  const id = await servedModel(BRAIN);
  if (!id) throw new Error(`the brain at ${BRAIN} lists no model`);
  return id;
}

/** Speech to text from WAV bytes, kept in memory: recordings never touch the disk. */
export async function transcribe(wav: Uint8Array, model: string): Promise<string> {
  const data = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString("base64");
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
 * The persona's voice: an agent-voice VoiceDesign voice, designed from its description on every call.
 */
const VOICE_NAME = process.env.AGENT_TALK_VOICE ?? PERSONA.voice;
/** Whether agent-voice knows the persona's voice, as one line for the startup log. */
export async function checkVoice(): Promise<string> {
  try {
    const h = await (await fetch(`${MOUTH}/v1/health`, { signal: AbortSignal.timeout(5000) })).json() as { voices?: string[] };
    return (h.voices ?? []).includes(VOICE_NAME) ? `voice: ${VOICE_NAME}`
      : `voice: ${VOICE_NAME} is not an agent-voice voice (it has: ${(h.voices ?? []).join(", ")}); set "voice" in persona.json`;
  } catch { return "voice: unknown"; } // preflight already named a dead mouth
}

/** Speak one sentence: returns the WAV bytes and how long synthesis took. */
export async function synthesize(text: string, retried = false): Promise<{ wav: Uint8Array; ms: number }> {
  const t0 = performance.now();
  const r = await fetch(`${MOUTH}/v1/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen3-tts", input: text, voice: VOICE_NAME, response_format: "wav" }),
  });
  if (!r.ok) {
    const detail = await r.text();
    // One rare bad sample (cut short or overlong) is worth one more try; a second failure is reported.
    if (r.status >= 500 && !retried) return synthesize(text, true);
    throw new Error(`mouth ${r.status}: ${detail}`);
  }
  return { wav: new Uint8Array(await r.arrayBuffer()), ms: performance.now() - t0 };
}

/**
 * A fixed line (greeting, cue) synthesized once and kept in STATE_DIR/cues, keyed by voice and text, so startup
 * skips those TTS calls and each cue sounds the same every time. Delete the folder after changing a voice.
 */
export async function cachedClip(text: string): Promise<Uint8Array> {
  const dir = join(STATE_DIR, "cues");
  const f = join(dir, new Bun.CryptoHasher("sha256").update(`${VOICE_NAME}\n${text}`).digest("hex").slice(0, 32) + ".wav");
  if (existsSync(f)) {
    const cached = new Uint8Array(readFileSync(f));
    // Whole only if the RIFF size matches the file and the WAV parses; otherwise it was cut short, so make it again.
    const whole = cached.length >= 12 && new DataView(cached.buffer, cached.byteOffset).getUint32(4, true) + 8 === cached.length;
    try { if (whole) { wavClip(cached); return cached; } } catch { /* damaged */ }
  }
  const { wav } = await synthesize(text);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Written whole, then renamed into place, so an interrupted write never leaves a cut-short cue behind.
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, wav, { mode: 0o600 });
  renameSync(tmp, f);
  return wav;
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
export const clipSeconds = (c: Clip) => c.pcm.length / (2 * c.channels * c.rate);

/**
 * One sox player that stays open: each clip's PCM goes straight to it, so sentences play back to back with no
 * per-clip start-up (afplay spent about 0.8 s of silence per clip). sox reads a private FIFO that it opens itself,
 * in blocking mode: a pipe from Bun is non-blocking, and sox took the first pause between sentences ("no data
 * yet") as the end of input, quit, and the next sentence was lost. play() resolves when the clip should have
 * finished, or at once if stop() cuts the sound or the player dies; it returns false when the clip did not play
 * out. The next play() after a stop opens a fresh player.
 */
/**
 * sox reads its input a whole block at a time and waits for a block to fill: with its default 8 KB block, the last
 * 276 ms of a reply sat unplayed ("tell me what you actually want to d"). A 1 KB block holds back at most 20 ms,
 * and TAIL_PAD bytes of silence after each clip push even that through. Exported for tests.
 */
export const SOX_BUFFER = 1024;
export const TAIL_PAD = 2 * SOX_BUFFER;
export const playArgs = (c: { rate: number; channels: number }, src: string) =>
  ["play", "-q", "--buffer", String(SOX_BUFFER), "-t", "raw", "-r", String(c.rate), "-e", "signed-integer", "-b", "16", "-c", String(c.channels), src];

/** `argsFor` builds the player command; tests swap in one that writes to a file instead of the speakers. */
export function speaker(argsFor: (c: Clip, src: string) => string[] = playArgs) {
  type Player = { proc: Bun.Subprocess<"ignore", "ignore", "pipe">; fifo: string; out: Promise<FileHandle>; writes: Promise<unknown>; opened: boolean };
  let p: Player | null = null, format = "", endsAt = 0;
  const waiting = new Set<(played: boolean) => void>();
  const release = (played: boolean) => { for (const w of [...waiting]) w(played); };
  // Closes our end and removes the FIFO. If sox never opened it, our pending open is still waiting for a reader:
  // opening the read end ourselves, without blocking, lets that open finish so nothing is left hanging.
  const cleanup = (pl: Player) => {
    if (!pl.opened) try { closeSync(openSync(pl.fifo, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)); } catch { /* gone */ }
    void pl.out.then(fh => fh.close()).catch(() => {});
    rmSync(pl.fifo, { force: true });
  };
  function spawnPlayer(c: Clip): Player {
    const fifo = join(WORK, `speaker-${crypto.randomUUID()}.fifo`);
    mkdirSync(WORK, { recursive: true, mode: 0o700 });                // owner-only, as mkdtemp made it
    if (Bun.spawnSync(["mkfifo", "-m", "600", fifo]).exitCode !== 0) throw new Error(`speaker: mkfifo ${fifo} failed`);
    let proc: Player["proc"];
    try {
      proc = Bun.spawn(argsFor(c, fifo),
        { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    } catch (e) { rmSync(fifo, { force: true }); throw e; }           // sox never started: nothing will open the FIFO
    const pl: Player = { proc, fifo, out: open(fifo, "w"), writes: Promise.resolve(), opened: false };
    pl.writes = pl.out.then(() => { pl.opened = true; });
    void proc.exited.then(async code => {
      cleanup(pl);
      if (p !== pl) return;                                    // replaced or stopped on purpose
      p = null; endsAt = 0; release(false);                    // release first: the error text can take a while
      console.error(`      speaker: play exited ${code}: ${(await new Response(proc.stderr).text()).trim().slice(-300)}`);
    });
    return pl;
  }
  const stop = () => {
    const old = p; p = null; endsAt = 0;
    if (old) { try { old.proc.kill(); } catch { /* gone */ } cleanup(old); }
    release(false);
  };
  process.on("exit", stop);
  return {
    async play(c: Clip, signal?: AbortSignal): Promise<boolean> {
      if (signal?.aborted) return false;
      const f = `${c.rate}/${c.channels}`;
      if (!p || p.proc.exitCode !== null || f !== format) { stop(); p = spawnPlayer(c); format = f; }
      const pl = p;
      // Writes go in order, each to the last byte (a write may take only part); a failed one (the player died) ends
      // this player and releases its waits. A clip counts as played only once all of it reached the player.
      // The clip's end is set when its write begins (after the clips before it), so a late write moves it later too.
      let clipEnd = 0;
      const written = pl.writes.then(async () => {
        const fh = await pl.out;
        if (p !== pl) return false;                                     // stopped meanwhile: never touch the next player's schedule
        // The pad pushes the clip's last block through; whole frames only, so the next clip stays aligned.
        const frame = 2 * c.channels, pad = Math.ceil(TAIL_PAD / frame) * frame;
        const pcm = new Uint8Array(c.pcm.length + pad);
        pcm.set(c.pcm);
        clipEnd = endsAt = Math.max(performance.now(), endsAt) + (pcm.length / (2 * c.channels * c.rate)) * 1000;
        for (let off = 0; off < pcm.length;) off += (await fh.write(pcm, off)).bytesWritten;
        return true;
      }).catch(() => { if (p === pl) stop(); return false; });
      pl.writes = written;
      return new Promise<boolean>(resolve => {
        let t: ReturnType<typeof setTimeout> | undefined;
        const finish = (played: boolean) => { clearTimeout(t); waiting.delete(finish); signal?.removeEventListener("abort", onAbort); resolve(played); };
        const onAbort = () => finish(false);
        waiting.add(finish);
        signal?.addEventListener("abort", onAbort, { once: true });
        void written.then(ok => {
          if (!waiting.has(finish)) return;                               // already stopped or aborted
          if (!ok) finish(false); else t = setTimeout(() => finish(true), Math.max(0, clipEnd - performance.now()));
        });
      });
    },
    stop,
  };
}
const SPEAKER = speaker();

/** Cut streaming text into speakable sentences; returns [complete sentences, remainder]. */
export function cutSentences(buffer: string): [string[], string] {
  const out: string[] = [];
  let rest = buffer;
  const re = /^([\s\S]*?[.!?…]["')\]*_]*)(\s+)/;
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

/** Text deltas from an OpenAI-style SSE stream; bad lines skipped. */
export async function* deltas(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  for await (const line of readLines(body.pipeThrough(new TextDecoderStream()).getReader())) {
    if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
    try {
      const d = JSON.parse(line.slice(6)).choices?.[0]?.delta?.content;
      if (d) yield String(d);
    } catch { /* a malformed event is skipped, never fatal */ }
  }
}

export type Turn = { role: "user" | "assistant"; content: string };

/** One streamed reply from the local Qwen, given the last 20 turns; the pacing note rides on the newest one. */
export async function qwenStream(model: string, system: string, history: Turn[], signal?: AbortSignal): Promise<AsyncGenerator<string>> {
  const recent = history.slice(-20);
  const last = recent.at(-1);
  const turns = last?.role === "user" ? [...recent.slice(0, -1), { role: "user", content: `${last.content}\n\n${PACING}` }] : recent;
  const r = await fetch(`${BRAIN}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model, stream: true, temperature: 0.8, max_tokens: 400,
      messages: [{ role: "system", content: system }, ...turns],
    }),
    signal,
  });
  if (!r.ok || !r.body) throw new Error(`brain ${r.status}`);
  return deltas(r.body);
}

/**
 * A whole reply in one voice call. A long single call is occasionally refused (agent-voice judged a 57-word
 * reply "suspiciously short audio" twice), so then the reply is made sentence by sentence and joined: a few
 * voice shifts beat losing the reply. Mono 16-bit, as agent-voice speaks.
 */
export async function synthesizeReply(text: string): Promise<{ wav: Uint8Array; ms: number }> {
  try { return await synthesize(text); } catch (e) {
    // Only agent-voice's refusal of a bad sample ("suspiciously short/long audio", a 502) is worth splitting; a dead
    // mouth, a gateway error or a bad request fails at once rather than multiplying calls.
    if (!/mouth 502: .*suspiciously (short|long)/.test(String(e))) throw e;
    const [done, rest] = cutSentences(text + " ");
    const parts = [...done, rest].map(s => s.trim()).filter(Boolean);
    if (parts.length < 2) throw e;
    console.error(`      mouth: whole reply refused (${String(e).slice(0, 100)}); speaking it sentence by sentence`);
    const t0 = performance.now();
    const clips: Clip[] = [];
    for (const p of parts) {
      try { clips.push(wavClip((await synthesize(p)).wav)); }
      catch (err) { console.error(`      mouth: skipped "${p.slice(0, 60)}": ${String(err).slice(0, 100)}`); } // the rest still plays
    }
    if (!clips.length || clips.some(c => c.channels !== 1 || c.rate !== clips[0]!.rate)) throw e;
    const pcm = new Uint8Array(clips.reduce((n, c) => n + c.pcm.length, 0));
    let off = 0; for (const c of clips) { pcm.set(c.pcm, off); off += c.pcm.length; }
    return { wav: wavFile(pcm, clips[0]!.rate), ms: performance.now() - t0 };
  }
}

/** cue: a pre-made clip, as base64 WAV, played in order with the speech. */
export type SpeechItem = { text: string; cue?: string };
/**
 * Every Qwen3-TTS call re-designs the voice from its description, so each call sounds a little different:
 * a fast first sentence sent alone came out in a different voice and tone from the rest. So a reply is spoken
 * in one call, once it is complete (drain). A cue is a pre-made clip and plays as soon as it arrives; text before
 * it is spoken first, so the order holds. About 2 s more to first audio, measured, for one steady voice.
 */
export function speechQueue(speak: (text: string) => Promise<void>, play: (item: SpeechItem) => void = () => {}) {
  const queue: SpeechItem[] = [];
  let running: Promise<void> | null = null, draining = false;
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
          if (k === queue.length && !draining) break;               // the reply is still coming: hold it for one call
          const text = queue.splice(0, k).map(x => x.text).join(" ");
          try { await speak(text); } catch (e) { console.error(`mouth: ${e}`); }
        }
      } finally {
        running = null;
        settle();
        // Go again only if something can go now: a cue, or anything once draining. Held text waits for drain().
        if (queue.some(x => x.cue) || (draining && queue.length)) kick();
      }
    })();
  };
  return {
    push(item: SpeechItem) { queue.push(item); kick(); },
    /** The reply is complete: speak whatever is held, then wait until everything has been spoken. */
    async drain() {
      draining = true;
      try { do { kick(); while (running) await running; } while (queue.length); } finally { draining = false; }
    },
  };
}

export function forSpeech(text: string): string {
  return text.replace(/[*_`#>~]/g, "").replace(/\p{Extended_Pictographic}/gu, "").replace(/\s+/g, " ").trim();
}

/**
 * Turns a growing reply into speakable sentences: fenced code is never read aloud and the identity line is
 * dropped. 🗣️ marks what is meant to be heard, so its text is spoken without the marker or its "Name:" label.
 */
/**
 * Drops the 🗣️ marker that opens a line and, when it is the persona's own name, the speaker label after it
 * ("🗣️ Ada: Done." → "Done."; "🗣️ Chapter 2: Go." keeps its words). An inline 🗣️ keeps everything after it
 * (forSpeech drops the emoji). Indentation before the marker is kept, so text already spoken never shifts.
 */
export function unmarkSpoken(text: string): string {
  return text.replace(new RegExp(`((?:^|\\n)[ \\t]*)🗣️?[ \\t]*(?:${escapedName()}(?: on [^:\\n]+)?:\\s)?`, "gu"), "$1");
}

export function speechFilter() {
  let full = "", consumed = 0;
  const clean = (final = false) => {
    let t = full.replace(/```[\s\S]*?(```|$)/g, " It is on your screen. ");
    // A 🗣️ line waits until its label can be told apart (a colon, 80 characters, or the end of the reply),
    // so no part of a label is spoken and no text already spoken is removed later.
    const open = /(?:^|\n)[ \t]*🗣️?[^\n]*$/u.exec(t);
    if (!final && open && !/:\s/.test(open[0]) && open[0].length < 80) t = t.slice(0, open.index);
    return unmarkSpoken(t);
  };
  const pick = (s: string[]) => s.map(x => x.replace(/\s+/g, " ").trim()).filter(x => x && !isIdentityLine(forSpeech(x)));
  return {
    push(delta: string): string[] {
      full += delta;
      const pending = clean().slice(consumed);
      const [sentences, rest] = cutSentences(pending);
      consumed += pending.length - rest.length;
      return pick(sentences);
    },
    flush(): string[] { const rest = clean(true).slice(consumed); consumed += rest.length; return pick(rest.trim() ? [rest] : []); },
    get text() { return full; },
  };
}

const history: Turn[] = [];

/** --brain hermes|claude|codex: an agent with tools thinks; without it, the plain local Qwen. */
const ARG_BRAIN = process.argv.includes("--brain") ? process.argv[process.argv.indexOf("--brain") + 1] : undefined;
const MAC_BRAIN: BrainId | null = isBrain(ARG_BRAIN) ? ARG_BRAIN : null;
const MAC_SESSION = crypto.randomUUID();
const SPOKEN_RULES = `This conversation is spoken out loud with ${PERSONA.user} at this Mac. Answer in one to three short, plain spoken sentences: no markdown, lists, code, emoji, identity line, or closer line. Check anything about this Mac with a tool before answering.`;

/**
 * Text deltas from an agent turn, tool steps printed as they start. Nobody can answer an approval at the Mac,
 * so a tool that needs one is denied, the same way Claude Code refuses a tool it would ask about.
 */
async function* agentDeltas(brain: BrainId, heard: string, signal: AbortSignal): AsyncGenerator<string> {
  for await (const ev of BRAINS[brain].run(heard, MAC_SESSION, SPOKEN_RULES, signal)) {
    if (ev.type === "delta") yield ev.text;
    else if (ev.type === "tool") console.log(`      ⚙ ${ev.tool}: ${ev.preview.slice(0, 120)}`);
    else if (ev.type === "approval") {
      const ok = await ev.answer("deny").catch(() => false);
      console.log(ok ? `      ✖ denied (approvals need the phone): ${ev.command}`
        : `      ⚠ could not deny ${ev.command}; the run is waiting on an approval nobody can give here, space stops it`);
    }
    else if (ev.type === "done" && ev.failed) console.error(`      ${brain} turn failed`);
  }
}

/** One reply. Aborting the signal (space pressed again) stops the brain and the speaker at once. */
async function turn(heard: string, brainId: string, tEnd: number, tStt0: number, tStt: number, signal = new AbortController().signal) {
  console.log(`\nyou:  ${heard}`);
  if (!heard) return;
  history.push({ role: "user", content: heard });

  const stream = MAC_BRAIN ? agentDeltas(MAC_BRAIN, heard, signal) : await qwenStream(brainId, SYSTEM, history, signal);

  const speaking: Promise<{ wav: Uint8Array; ms: number }>[] = [];
  let tFirstToken = 0, tFirstSentence = 0, tFirstAudio = 0, ttsMs = 0, audioS = 0;
  let done = false;
  let wake = () => {};
  const nudge = () => { const w = wake; wake = () => {}; w(); };
  signal.addEventListener("abort", () => { SPEAKER.stop(); nudge(); }, { once: true });
  const player = (async () => {
    for (let i = 0; ; i++) {
      while (i >= speaking.length) { if (done || signal.aborted) return; await new Promise<void>(r => (wake = r)); }
      if (signal.aborted) return;
      let job: { wav: Uint8Array; ms: number };
      try { job = await speaking[i]!; } catch { continue; } // already reported by the mouth queue; keep talking
      let clip: Clip;
      try { clip = wavClip(job.wav); } catch (e) { console.error(`      speaker: ${e}`); continue; } // skip a bad clip, keep talking
      ttsMs += job.ms; audioS += clipSeconds(clip);
      if (!tFirstAudio) tFirstAudio = performance.now();
      await SPEAKER.play(clip, signal);
    }
  })();
  // One voice call per reply, made once the reply is complete (see speechQueue).
  const mouth = speechQueue(async text => { const job = synthesizeReply(text); speaking.push(job); nudge(); await job; });
  const say = (s: string) => {
    if (signal.aborted) return;
    if (!tFirstSentence) tFirstSentence = performance.now();
    const t = forSpeech(s);
    if (t) mouth.push({ text: t });
  };
  const speech = speechFilter();

  try {
    for await (const delta of stream) {
      if (signal.aborted) break;
      if (!tFirstToken) tFirstToken = performance.now();
      speech.push(delta).forEach(say);
    }
  } catch (e) { if (!signal.aborted) throw e; }
  speech.flush().forEach(say);
  const reply = speech.text;
  await mouth.drain();
  done = true;
  nudge();
  console.log(`${PERSONA.name.toLowerCase()}:  ${reply.trim()}`);
  await player;
  if (signal.aborted) console.log("      [cut off]");
  history.push({ role: "assistant", content: reply.trim() + (signal.aborted ? " [cut off]" : "") });
  if (signal.aborted) return;

  const s = (t: number) => ((t - tEnd) / 1000).toFixed(2);
  console.log(
    `      timings from end of speech: heard ${s(tStt)}s (stt ${((tStt - tStt0) / 1000).toFixed(2)}s)` +
      ` · first token ${s(tFirstToken)}s · first sentence ${s(tFirstSentence)}s` +
      ` · first-audio ${s(tFirstAudio)}s · tts ${(ttsMs / 1000).toFixed(1)}s for audio ${audioS.toFixed(1)}s`,
  );
}

const SERVICES = [
  { name: "ears", url: `${EARS}/v1/models`, hint: "run ./serve-ears.sh" },
  { name: "brain", url: `${BRAIN}/v1/models`, hint: "start your local model server (OpenAI-compatible, port 8000)" },
  { name: "mouth", url: `${MOUTH}/health`, hint: "install agent-voice (agent-voice/setup/setup.sh)" },
];

/** All three servers answer, or the first that does not is named with how to start it. */
export async function preflight() {
  const up = await Promise.all(SERVICES.map(s => fetch(s.url, { signal: AbortSignal.timeout(5000) }).then(r => r.ok, () => false)));
  const down = SERVICES.find((_, i) => !up[i]);
  if (down) { console.error(`${down.name} is not answering at ${down.url} — ${down.hint}`); process.exit(1); }
}

/** The persona's name, escaped for use inside a RegExp. */
function escapedName(): string {
  return PERSONA.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A harness's identity banner, never part of the answer ("Ada here.", "Ada on Codex here."). */
export function isIdentityLine(text: string): boolean {
  return new RegExp(`^${escapedName()}( on [\\w .-]+)? here\\.?$`, "i").test(text.trim());
}

if (import.meta.main) {
  await preflight();
  const voiceNote = await checkVoice();
  if (ARG_BRAIN !== undefined && ARG_BRAIN !== "qwen" && !MAC_BRAIN) { console.error(`--brain must be qwen or one of: ${Object.keys(BRAINS).join(", ")}`); process.exit(1); }
  if (MAC_BRAIN) {
    const why = BRAINS[MAC_BRAIN].missing();
    if (why) { console.error(`--brain ${MAC_BRAIN}: ${why}`); process.exit(1); }
    console.log(`brain: ${BRAINS[MAC_BRAIN].label}${BRAINS[MAC_BRAIN].offline ? "" : " (cloud; ears and mouth stay on this Mac)"}`);
  }
  const earsId = await earsModel();
  const brainId = await brainModel();
  if (process.argv.includes("--selftest")) {
    const aiff = join(WORK, "q.aiff"), wav = join(WORK, "q.wav");
    const question = process.argv[process.argv.indexOf("--selftest") + 1]?.startsWith("--") === false
      ? process.argv[process.argv.indexOf("--selftest") + 1]
      : `Hey ${PERSONA.name}, it's been three days without power. Give me one honest reason to stay optimistic.`;
    Bun.spawnSync(["say", "-o", aiff, question]);
    Bun.spawnSync(["afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff, wav]);
    console.log(`said: ${question}`);
    console.log(voiceNote);
    const tEnd = performance.now();
    const heard = await transcribe(new Uint8Array(readFileSync(wav)), earsId);
    await turn(heard, brainId, tEnd, tEnd, performance.now());
    process.exit(0);                                    // a brain kept running for follow-ups must not hold the self-test open
  } else {
    const mic = openMic();
    process.on("exit", () => mic.close());
    // Greet out loud so the speakers are proven before anyone says a word.
    const hello = await cachedClip(PERSONA.catchphrase);
    console.log(voiceNote);
    await SPEAKER.play(wavClip(hello));

    let busy: Promise<void> = Promise.resolve();
    let current: AbortController | null = null;
    let mode: "hold" | "toggle" = "toggle";
    const ready = () => process.stdout.write(mode === "hold" ? "\n🎙  hold space to talk… " : "\n🎙  press space to talk… ");
    const begin = () => {
      if (mic.taking) return;
      current?.abort(); // talking over the reply cuts it off
      mic.start();
      process.stdout.write(mode === "hold" ? "\r🔴 listening (let go to send)…  " : "\r🔴 listening (space to send)…    ");
    };
    const end = () => {
      if (!mic.taking) return;
      const pcm = mic.stop();
      const tEnd = performance.now();
      if (pcm.length < 16000 * 2 * 0.3) { process.stdout.write("\r   too short, nothing sent.        "); ready(); return; }
      if (peak(pcm) === 0) {
        console.error("\nThe microphone is silent (all zeros): macOS is blocking this terminal. System Settings → Privacy & Security →" +
          " Microphone → turn on your terminal app, then restart it.");
        ready(); return;
      }
      const ctl = new AbortController();
      current = ctl;
      const wav = wavFile(pcm);                         // in memory only: the recording never touches the disk
      process.stdout.write("\r   got it, thinking…               ");
      const prev = busy;
      busy = (async () => {
        await prev; // a cut-off reply finishes unwinding first
        if (ctl.signal.aborted) return;
        const tStt0 = performance.now();
        const heard = await transcribe(wav, earsId);
        await turn(heard, brainId, tEnd, tStt0, performance.now(), ctl.signal);
      })().catch(e => console.error(`\nturn failed: ${e}`)).finally(() => {
        if (current === ctl) { current = null; ready(); }
      });
    };
    mode = await openKeys(e => {
      if (e.key === "interrupt") process.exit(0);
      if (e.key !== "space") return;
      if (mode === "hold") { if (e.kind === "press") begin(); else if (e.kind === "release") end(); }
      else if (e.kind === "press") (mic.taking ? end : begin)();
    });
    console.log(mode === "hold"
      ? `Hold space while you talk, let go to send. Space during a reply cuts ${PERSONA.name} off. Ctrl-C to stop.`
      : `This terminal cannot report key releases: press space to talk, space again to send. Ctrl-C to stop.`);
    ready();
  }
}
