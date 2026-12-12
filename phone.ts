#!/usr/bin/env bun
/**
 * agent-talk phone — talk with your agent from a phone browser on the same Wi-Fi, no Internet needed.
 *
 *   bun phone.ts            serve the talk page on https://<mac-ip>:8443
 *   bun phone.ts --setup    also serve the one-time certificate download on http://<mac-ip>:8080
 *   bun phone.ts --tailnet [mac.tailnet.ts.net]   talk from anywhere on your tailnet: sets up Tailscale Serve
 *                           (tailnet only) on :8444 and serves there; the name is detected when left out
 *   bun phone.ts [--tailnet [name]] --link        print the talk link and QR for a server already running
 *
 * The phone records while you hold the button; the Mac does ears → brain → mouth like talk.ts and
 * streams each spoken sentence back in order as soon as it exists.
 *
 * Security (see ISA ISC-13): phone browsers only allow the mic on HTTPS, so this makes a private
 * certificate authority once (~/.agent-talk/, 0700), name-constrained to private addresses and .local
 * so a stolen key cannot impersonate real websites. Every API call needs the secret token in
 * ~/.agent-talk/token, which reaches the phone only inside the URL fragment printed here (a fragment
 * is never sent over the network). Uploads are capped, decoded in a sandboxed way, and deleted.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { renderUnicodeCompact } from "uqr";
import {
  SYSTEM, WORK, brainModel, cachedClip, checkVoice, earsModel, forSpeech, preflight, qwenStream, speechFilter, speechQueue, synthesizeReply, transcribe, unmarkSpoken,
  type Turn,
} from "./talk.ts";
import { HOME, PERSONA, STATE_DIR, hermesMismatch, personaLine } from "./config.ts";
import { BRAINS, isBrain, type Approval, type BrainId } from "./brains.ts";
import { wavFile } from "./ptt.ts";

const CA_PORT = Number(process.env.AGENT_TALK_CA_PORT ?? 8080);
const MAX_UPLOAD = 4 * 1024 * 1024;   // ~60 s of phone Opus is ~0.5 MB
const MAX_SESSIONS = 8;
/** What the cues say: the clip is made from this text and the transcript shows the same words. */
const CUES = { busy: "One sec.", approval: "I need your OK on your screen." } as const;

/** The Mac's LAN IPv4 addresses (Wi-Fi, Ethernet, a phone hotspot), never loopback. */
function lanAddresses(): string[] {
  return Object.values(networkInterfaces()).flat()
    .filter((a): a is NonNullable<typeof a> => !!a && a.family === "IPv4" && !a.internal)
    .map(a => a.address);
}

function run(cmd: string[]): string {
  const r = Bun.spawnSync(cmd);
  if (r.exitCode !== 0) throw new Error(`${cmd.slice(0, 2).join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

/** The CA may only vouch for private addresses and local names, never a real website. */
const NAME_CONSTRAINTS = "nameConstraints=critical," + [
  "permitted;IP:10.0.0.0/255.0.0.0", "permitted;IP:172.16.0.0/255.240.0.0", "permitted;IP:192.168.0.0/255.255.0.0",
  "permitted;IP:127.0.0.0/255.0.0.0", "permitted;DNS:localhost", "permitted;DNS:local",
].join(",");

/** One CA (installed on the phone once), a server cert per start for today's addresses. */
export function certs(addrs: string[], dir = STATE_DIR) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const caKey = join(dir, "ca.key"), caPem = join(dir, "ca.pem"), caDer = join(dir, "agent-talk-ca.crt");
  if (existsSync(caPem) && !run(["openssl", "x509", "-in", caPem, "-noout", "-text"]).includes("Name Constraints")) {
    // An older, unconstrained CA: retire it so a fresh constrained one replaces it.
    const stamp = new Date().toISOString().slice(0, 10);
    for (const f of [caKey, caPem, caDer]) if (existsSync(f)) renameSync(f, `${f}.retired-${stamp}`);
  }
  if (!existsSync(caKey)) {
    run(["openssl", "req", "-x509", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", caPem,
      "-days", "825", "-subj", `/CN=${PERSONA.name} Talk Local CA`,
      "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
      "-addext", NAME_CONSTRAINTS]);
  }
  if (!existsSync(caDer)) run(["openssl", "x509", "-in", caPem, "-outform", "DER", "-out", caDer]);
  const host = hostname().replace(/\.local$/, "");
  const san = [...addrs.map(a => `IP:${a}`), "IP:127.0.0.1", "DNS:localhost", `DNS:${host}.local`].join(",");
  const key = join(dir, "server.key"), csr = join(dir, "server.csr"), crt = join(dir, "server.crt"), ext = join(dir, "server.ext");
  writeFileSync(ext, [
    "basicConstraints=CA:FALSE", "keyUsage=critical,digitalSignature,keyEncipherment", "extendedKeyUsage=serverAuth",
    "subjectKeyIdentifier=hash", "authorityKeyIdentifier=keyid,issuer", `subjectAltName=${san}`,
  ].join("\n"));
  run(["openssl", "req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", csr, "-subj", "/CN=agent-talk"]);
  run(["openssl", "x509", "-req", "-in", csr, "-CA", caPem, "-CAkey", caKey, "-days", "365", "-extfile", ext,
    "-set_serial", "0x" + Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("hex"), "-out", crt]);
  const fingerprint = run(["openssl", "x509", "-in", caPem, "-noout", "-fingerprint", "-sha256"]).split("=")[1].trim();
  return { key, crt, caPem, caDer, fingerprint };
}

/** The phone's secret: made once, owner-only, never sent anywhere but the URL fragment shown on the Mac. */
export function token(dir = STATE_DIR): string {
  const f = join(dir, "token");
  if (!existsSync(f)) writeFileSync(f, Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url"), { mode: 0o600 });
  return readFileSync(f, "utf8").trim();
}

export function authorized(req: Request, secret: string): boolean {
  const got = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
  const want = Buffer.from(secret);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Refuse requests another site's page makes from the same browser (CSRF). */
export function sameOrigin(req: Request, expectedOrigin?: string): boolean {
  if (req.headers.get("sec-fetch-site") === "cross-site") return false;
  const origin = req.headers.get("origin");
  return !origin || origin === (expectedOrigin ?? `https://${req.headers.get("host")}`);
}

/** Only the containers phone browsers record in; anything else is refused before ffmpeg sees it. */
export function demuxerFor(b: Uint8Array): string | null {
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "matroska";       // webm
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return "ogg";            // OggS
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return "mp4";            // ....ftyp
  return null;
}

/**
 * Decode phone audio to 16 kHz mono WAV: one known container, 60 s and 2.5 MB max, 15 s budget. ffmpeg writes raw
 * PCM to a pipe and the WAV header is ours, so its sizes are exact. WebM and Ogg come in on stdin; MP4 goes through a
 * private temp file, because an MP4 with its index at the end needs to seek (a 55 s one fails from a pipe).
 */
export async function decode(audio: Uint8Array, demuxer: string): Promise<Uint8Array | null> {
  const seek = demuxer === "mp4";
  const src = seek ? join(WORK, `phone-${crypto.randomUUID()}.mp4`) : null;
  try {
    if (src) writeFileSync(src, audio, { mode: 0o600 });
    const p = Bun.spawn(["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", src ? "file,pipe" : "pipe", "-f", demuxer,
      "-i", src ?? "pipe:0", "-t", "60", "-ac", "1", "-ar", "16000", "-f", "s16le", "-fs", "2500000", "pipe:1"],
      { stdin: src ? "ignore" : new Blob([audio]), stdout: "pipe", stderr: "pipe", timeout: 15_000 });
    const [pcm, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) { console.error(`ffmpeg (${code}): ${err.trim().slice(-300)}`); return null; }
    return wavFile(new Uint8Array(pcm), 16000);
  } catch (e) {
    console.error(`decode: ${e}`);
    return null;
  } finally {
    if (src) try { rmSync(src, { force: true }); } catch (e) { console.error(`decode cleanup: ${e}`); } // never blocks the next turn
  }
}

const sessions = new Map<string, Turn[]>();
function historyFor(id: string): Turn[] {
  let h = sessions.get(id);
  if (!h) {
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
    sessions.set(id, (h = []));
  }
  return h;
}
let busy = false;

// ---- Work mode: a brain with tools (brains.ts) does the work; these are its spoken-turn rules.
const WORK_INSTRUCTIONS =
  `This turn is spoken aloud to ${PERSONA.user} through a phone, so the reply is heard instead of read. ` +
  `Do the real work with your tools as usual. Anything about this Mac (paths, the working directory, files, processes, time, what is installed) you check with a tool before answering, never from memory or a guess; this is a Mac, and home is ${HOME}. Then answer in one or two short, plain spoken sentences with the result: ` +
  "no markdown, lists, tables, code, file dumps, identity line, or closer line. If there is detail worth reading, say it is on the screen. " +
  `The words come through speech-to-text, so names may be mangled. Code lives in ${PERSONA.codeDirs.join(" and ")}: ` +
  "look there first, and never search the whole home folder or ~/Library, which trips macOS privacy prompts nobody is at the Mac to answer." +
  (PERSONA.workNotes ? " " + PERSONA.workNotes : "");
const TALK_NOTE = "\n- In this mode you have no tools and cannot see files or run anything; if asked for real work, say to flip the switch to Work.";

/** The turn in progress, from upload to reply, so the phone can stop it or answer its pending approval. */
let current: { abort: AbortController; answer?: (choice: Approval) => Promise<boolean> } | null = null;


/** One spoken turn: phone audio in, NDJSON out (heard, tool/approval notes, audio per sentence in order, reply). */
async function turn(audio: Uint8Array, session: string, mode: "work" | "talk", earsId: string, brainId: string,
  cues: { busy: string; approval: string }, brain: BrainId): Promise<Response> {
  const missing = mode === "work" ? BRAINS[brain].missing() : null;
  if (missing) return new Response(missing, { status: 503 });
  const demuxer = demuxerFor(audio);
  if (!demuxer) return new Response("unsupported audio", { status: 415 });
  if (busy) return new Response("still answering", { status: 429 });
  busy = true;
  const t0 = performance.now();
  const cleanup = () => { busy = false; current = null; };
  const wav = await decode(audio, demuxer);
  if (!wav) { cleanup(); return new Response("could not read that audio", { status: 400 }); }

  // Stoppable from the start: a hang-up during transcription must not go on to launch a run nobody hears.
  const abort = new AbortController();
  current = { abort };
  const history = historyFor(session);
  const enc = new TextEncoder();
  const secs = (t: number) => Number(((t - t0) / 1000).toFixed(2));
  const body = new ReadableStream({
    // The phone hung up or lost Wi-Fi: stop the run so it does not keep working unseen.
    cancel() { if (current) stop(); },
    async start(ctl) {
      const send = (o: object) => { try { ctl.enqueue(enc.encode(JSON.stringify(o) + "\n")); } catch { /* phone went away */ } };
      // One voice call per reply (each call can shift the voice), sent the moment it is ready.
      let said = 0, n = 0, tFirstAudio = 0;
      const sendWav = (b64: string, text: string, i: number) => {
        if (!tFirstAudio) tFirstAudio = performance.now();
        send({ type: "audio", n: i, text, wav: b64 });
      };
      const mouth = speechQueue(async text => {
        const i = n++;
        const { wav } = await synthesizeReply(text);
        sendWav(Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString("base64"), text, i);
      }, item => sendWav(item.cue!, item.text, n++));
      const say = (s: string) => { const text = forSpeech(s); if (text) { said++; mouth.push({ text }); } };
      const cue = (path: string, text: string) => { said++; mouth.push({ text, cue: path }); };
      // Long tool runs can be silent for minutes; a ping every 10 s keeps the phone connection open.
      const ping = setInterval(() => send({ type: "ping" }), 10_000);
      try {
        const heard = await transcribe(wav, earsId);
        const tHeard = performance.now();
        send({ type: "heard", text: heard });
        console.log(`\nyou (${mode === "work" ? `work · ${brain}` : mode}):  ${heard}`);
        if (!heard || abort.signal.aborted) { send({ type: "done" }); return; }
        const speech = speechFilter();
        let reply = "", cued = false;
        const onTool = (tool: string, preview: string) => {
          send({ type: "tool", tool, preview: preview.slice(0, 160) });
          console.log(`      ⚙ ${tool}: ${preview.slice(0, 120)}`);
          if (!cued && said === 0) { cued = true; cue(cues.busy, CUES.busy); }
        };

        if (mode === "talk") {
          history.push({ role: "user", content: heard });
          try {
            for await (const delta of await qwenStream(brainId, SYSTEM + TALK_NOTE, history, abort.signal)) speech.push(delta).forEach(say);
          } catch (e) { if (!abort.signal.aborted) throw e; }
          speech.flush().forEach(say);
          reply = speech.text.trim();
          history.push({ role: "assistant", content: reply });
        } else {
          const run = current!;
          let failed = false, stopped = false;
          for await (const ev of BRAINS[brain].run(heard, session, WORK_INSTRUCTIONS, abort.signal)) {
            switch (ev.type) {
              case "delta": speech.push(ev.text).forEach(say); break;
              case "tool": onTool(ev.tool, ev.preview); break;
              case "approval":
                run.answer = ev.answer;
                send({ type: "approval", command: ev.command, description: ev.description });
                console.log(`      ⏸ approval needed: ${ev.command}`);
                cue(cues.approval, CUES.approval);
                break;
              case "approval.settled": run.answer = undefined; send({ type: "approval.settled" }); break;
              case "done": failed = !!ev.failed; stopped = !!ev.stopped; reply = (ev.text || speech.text).trim(); break;
            }
          }
          if (!reply) reply = speech.text.trim() || (stopped || abort.signal.aborted ? "Stopped." : failed ? "That run failed." : "");
        }
        if (mode === "work") {
          speech.flush().forEach(say);
          if (said === 0 && reply) say(unmarkSpoken(reply));
        }
        await mouth.drain();
        const timings = { heard: secs(tHeard), firstAudio: tFirstAudio ? secs(tFirstAudio) : null };
        console.log(`${PERSONA.name.toLowerCase()}:  ${reply}\n      server timings from upload: heard ${timings.heard}s · first audio ready ${timings.firstAudio}s`);
        send({ type: "reply", text: reply, timings });
      } catch (e) {
        console.error(e);                                   // detail stays on the Mac
        send({ type: "error", text: "Something went wrong on the Mac; check its terminal." });
      } finally {
        clearInterval(ping);
        await mouth.drain().catch(() => undefined);
        cleanup();
        try { ctl.close(); } catch { /* already closed */ }
      }
    },
  });
  return new Response(body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}

/** The phone answers a pending approval; only allow-once or deny, never a standing grant. */
async function approve(choice: string): Promise<Response> {
  if (choice !== "once" && choice !== "deny") return new Response("bad choice", { status: 400 });
  const answer = current?.answer;
  if (!answer) return new Response("nothing waiting", { status: 409 });
  const ok = await answer(choice).catch(() => false);
  console.log(`      ${choice === "once" ? "✔ allowed once" : "✖ denied"} from the phone${ok ? "" : " (refused)"}`);
  return new Response(ok ? "ok" : "refused", { status: ok ? 200 : 409 });
}

function stop(): Response {
  if (!current) return new Response("nothing running", { status: 409 });
  current.abort.abort();
  console.log("      ■ stop requested from the phone");
  // Accepted, not done: the brain confirms by ending the run, which the phone sees as the turn finishing.
  return new Response("stop requested", { status: 202 });
}

const SECURITY_HEADERS = {
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,user-scalable=no">
<meta name="theme-color" content="#111">
<title>__NAME__</title>
<style>
  html,body{margin:0;height:100%;background:#111;color:#ddd;font:16px/1.4 system-ui,sans-serif}
  body{display:flex;flex-direction:column;align-items:center;justify-content:space-between;padding:16px;box-sizing:border-box}
  #log{width:100%;max-width:520px;flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:8px}
  .you{align-self:flex-end;background:#2a3b4d;padding:8px 12px;border-radius:12px;max-width:85%}
  .agent{align-self:flex-start;background:#2b2b2b;padding:8px 12px;border-radius:12px;max-width:85%}
  .meta{align-self:center;color:#888;font-size:13px}
  #talk{width:64vw;max-width:260px;aspect-ratio:1;border-radius:50%;border:0;margin:16px 0 8px;
    background:#3a6b4a;color:#fff;font-size:22px;user-select:none;-webkit-user-select:none;touch-action:none}
  #talk.rec{background:#b03a3a}#talk.busy{background:#555}
  #hint{color:#888;font-size:14px;text-align:center;min-height:2.8em}
  #mode{align-self:stretch;max-width:520px;margin:0 auto 10px;width:100%;padding:10px;border-radius:10px;border:1px solid #444;
    background:#1d2a22;color:#cfe;font-size:15px}
  #mode.talk{background:#262626;color:#ccc}
  #brain{max-width:520px;width:100%;margin:0 auto 10px;padding:8px;border-radius:10px;border:1px solid #444;background:#1e1e1e;color:#cfe;font-size:14px}
  #brain[hidden]{display:none}
  #out{max-width:520px;width:100%;margin:0 auto 10px;padding:8px;border-radius:10px;border:1px solid #444;background:#1e1e1e;color:#ccc;font-size:14px}
  .agent{white-space:pre-wrap}
  .tool{align-self:flex-start;color:#9ab;font:13px/1.3 ui-monospace,monospace;max-width:92%;overflow-wrap:anywhere}
  .approval{align-self:stretch;background:#3a2a10;border:1px solid #a77;border-radius:12px;padding:10px 12px}
  .approval code{display:block;font:13px ui-monospace,monospace;margin:6px 0;overflow-wrap:anywhere;color:#fdc}
  .approval button{font-size:16px;padding:10px 16px;margin:4px 8px 0 0;border-radius:8px;border:0}
  .approval .ok{background:#3a6b4a;color:#fff}.approval .no{background:#7a2b2b;color:#fff}
</style></head><body>
<button id="mode"></button>
<button id="brain"></button>
<button id="out"></button>
<div id="log"></div>
<button id="talk">Start</button>
<div id="hint">Tap Start once. Then hold to talk and let go, or tap to start and tap again to stop.</div>
<script>
const btn = document.getElementById("talk"), log = document.getElementById("log"), hint = document.getElementById("hint");
// The key arrives once in the URL fragment (never sent over the network), then lives in this browser only.
const k = new URLSearchParams(location.hash.slice(1)).get("k");
if (k) { localStorage.setItem("talkKey", k); history.replaceState(null, "", location.pathname); }
// Pages from before the rename kept the key and settings under fig* names; carry them over once.
for (const n of ["Key", "Mode", "Speaker"]) if (localStorage.getItem("fig" + n) && !localStorage.getItem("talk" + n)) localStorage.setItem("talk" + n, localStorage.getItem("fig" + n));
const key = localStorage.getItem("talkKey");
let session = sessionStorage.getItem("talkSession");
if (!session) { session = crypto.randomUUID(); sessionStorage.setItem("talkSession", session); }
const auth = { authorization: "Bearer " + key, "x-agent-session": session };
const modeBtn = document.getElementById("mode");
let mode = localStorage.getItem("talkMode") || "work";
const BRAINS = __BRAINS__;
const brainBtn = document.getElementById("brain");
let brain = Object.hasOwn(BRAINS, localStorage.getItem("talkBrain") || "") ? localStorage.getItem("talkBrain") : "hermes";
const showMode = () => {
  modeBtn.textContent = mode === "work" ? "Work: agent with tools (tap for fast talk)" : "Talk: fast local Qwen, no tools (tap for work)";
  modeBtn.className = mode;
  brainBtn.hidden = mode !== "work";
  brainBtn.textContent = "🧠 " + BRAINS[brain].label + (BRAINS[brain].offline ? "" : " · cloud") + " (tap to change)";
};
modeBtn.onclick = () => { mode = mode === "work" ? "talk" : "work"; localStorage.setItem("talkMode", mode); showMode(); };
brainBtn.onclick = () => {
  if (busy) return;
  const ids = Object.keys(BRAINS); brain = ids[(ids.indexOf(brain) + 1) % ids.length];
  localStorage.setItem("talkBrain", brain); showMode();
};
showMode();
function approvalCard(m) {
  const d = add("approval", "");
  d.append("It wants to run this" + (m.description ? " (" + m.description + ")" : "") + ":");
  const c = document.createElement("code"); c.textContent = m.command; d.append(c);
  const choose = choice => { d.querySelectorAll("button").forEach(b => b.disabled = true);
    fetch("approve", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ choice }) })
      .then(r => add("meta", r.ok ? (choice === "once" ? "allowed once" : "denied") : "too late; it timed out")); };
  for (const [label, choice, cls] of [["Allow once", "once", "ok"], ["Deny", "deny", "no"]]) {
    const b = document.createElement("button"); b.textContent = label; b.className = cls; b.onclick = () => choose(choice); d.append(b);
  }
  return d;
}
let ctx, stream, rec, chunks = [], recording = false, pressedAt = 0, playing = Promise.resolve(), busy = false;
const add = (cls, text) => { const d = document.createElement("div"); d.className = cls; d.textContent = text; log.append(d); log.scrollTop = log.scrollHeight; return d; };
const b64 = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u.buffer; };
if (!key) { btn.disabled = true; hint.textContent = "Missing key. Open the full link the Mac printed (the part after #)."; }
function play(buf) {
  const decoded = ctx.decodeAudioData(buf);
  playing = playing.then(() => decoded.then(ab => new Promise(res => {
    const s = ctx.createBufferSource(); s.buffer = ab; s.connect(ctx.destination); s.onended = res; s.start();
  }))).catch(e => add("meta", "playback: " + e));
  return playing;
}
// Android routes sound to the earpiece (call mode) while a mic with echo cancellation is open, so in
// Speaker mode the mic is opened only while you talk and closed before the answer plays.
const MIC = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
const outBtn = document.getElementById("out");
let speaker = localStorage.getItem("talkSpeaker") !== "0";
const showOut = () => { outBtn.textContent = speaker ? "🔊 Speaker (tap for earpiece)" : "📞 Earpiece (tap for speaker)"; };
outBtn.onclick = () => { speaker = !speaker; localStorage.setItem("talkSpeaker", speaker ? "1" : "0"); showOut(); if (speaker && !recording) closeMic(); };
showOut();
async function openMic() {
  if (!stream || stream.getAudioTracks().every(t => t.readyState === "ended")) stream = await navigator.mediaDevices.getUserMedia(MIC);
  return stream;
}
function closeMic() { if (speaker && stream) { stream.getTracks().forEach(t => t.stop()); stream = null; } }
async function begin() {
  ctx = new AudioContext();
  try { await openMic(); closeMic(); }
  catch (e) { hint.textContent = "No microphone: " + e.message + ". This page needs HTTPS with the Agent Talk certificate installed."; return; }
  try { await navigator.wakeLock?.request("screen"); } catch {}
  const r = await fetch("hello", { headers: auth });
  if (r.status === 401) { hint.textContent = "The key was refused. Open the newest link the Mac printed."; return; }
  btn.textContent = "Hold to talk"; hint.textContent = "";
  play(await r.arrayBuffer());
}
async function startRec() {
  recording = true; btn.classList.add("rec"); btn.textContent = "Listening…";
  try { await openMic(); } catch (e) { recording = false; btn.classList.remove("rec"); btn.textContent = "Hold to talk"; add("meta", "mic: " + e.message); return; }
  if (!recording) { closeMic(); return; }          // let go before the mic was ready
  const type = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find(t => MediaRecorder.isTypeSupported(t));
  rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
  chunks = []; rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  rec.onstop = () => { closeMic(); send(new Blob(chunks, { type: rec.mimeType })); };
  rec.start();
}
function stopRec() {
  recording = false; btn.classList.remove("rec");
  if (rec && rec.state === "recording") rec.stop(); else { closeMic(); btn.textContent = "Hold to talk"; }
}
async function send(blob) {
  busy = true; btn.classList.add("busy"); btn.textContent = "Thinking…";
  const t0 = performance.now(); let first = 0, said, card;
  try {
    const r = await fetch("turn", { method: "POST", body: blob, headers: { ...auth, "x-agent-mode": mode, "x-agent-brain": brain } });
    if (mode === "work") btn.textContent = "Working… tap to stop";
    if (!r.ok) throw new Error(r.status === 413 ? "that was too long; keep turns under a minute" : r.status === 503 ? await r.text() : "the Mac refused (" + r.status + ")");
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader(); let buf = "";
    for (let c = await reader.read(); !c.done; c = await reader.read()) {
      buf += c.value; const lines = buf.split("\\n"); buf = lines.pop();
      for (const line of lines) {
        if (!line) continue; let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.type === "heard") add("you", m.text || "(didn't catch that)");
        if (m.type === "audio") {
          play(b64(m.wav));
          if (!first) { first = performance.now(); said = add("agent", ""); }
          said.textContent += (said.textContent ? " " : "") + m.text;
        }
        if (m.type === "tool") add("tool", "⚙ " + m.tool + ": " + m.preview);
        if (m.type === "approval") card = approvalCard(m);
        if (m.type === "approval.settled" && card) card.querySelectorAll("button").forEach(b => b.disabled = true);
        if (m.type === "reply") {
          if (m.text) { if (!said) said = add("agent", ""); said.textContent = m.text; }
          add("meta", first ? "first audio " + ((first - t0) / 1000).toFixed(1) + "s after you let go" : "done");
        }
        if (m.type === "error") add("meta", m.text);
      }
    }
  } catch (e) { add("meta", "error: " + e.message); }
  busy = false; btn.classList.remove("busy"); btn.textContent = "Hold to talk";
}
btn.oncontextmenu = e => e.preventDefault();
btn.onpointerdown = e => {
  e.preventDefault();
  if (!ctx) return begin();
  if (busy) { if (mode === "work") { fetch("stop", { method: "POST", headers: auth }); btn.textContent = "Stopping…"; } return; }
  if (recording) return stopRec();          // second tap in tap mode
  ctx.resume(); pressedAt = performance.now(); startRec();
};
btn.onpointerup = btn.onpointercancel = () => {
  if (recording && performance.now() - pressedAt > 350) stopRec();   // hold mode: let go to send
};
</script></body></html>`;

const CA_PAGE = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font:17px/1.5 system-ui;padding:20px;max-width:560px">
<h2>Agent Talk, one-time phone setup</h2>
<ol>
<li><a href="/agent-talk-ca.crt">Download the Agent Talk certificate</a>.</li>
<li>Open <b>Settings → Security &amp; privacy → More security settings → Encryption &amp; credentials → Install a certificate → CA certificate</b>, tap <b>Install anyway</b>, and pick <b>agent-talk-ca.crt</b> from Downloads. (Search Settings for "CA certificate" if the menus differ.)</li>
<li>Check it: <b>Trusted credentials → User → … Talk Local CA</b>. Its SHA-256 fingerprint must match the one printed in the Mac's terminal. If it differs, remove it.</li>
<li>Open the talk link the Mac printed (the whole thing, including the part after #) and add it to your home screen.</li>
</ol></body>`;

/**
 * The Tailscale Serve origin, checked on the raw text: URL parsing would quietly drop a ":443" and collapse "/x/..",
 * so a value with either would pass a check made after it.
 */
export function tailnetOrigin(value: string): string {
  if (!/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\/?$/.test(value)) {
    throw new Error(`AGENT_TALK_TAILNET_ORIGIN must be a bare https://<host>.<tailnet>.ts.net origin (lowercase, no port or path); got ${JSON.stringify(value)}`);
  }
  return new URL(value).origin;
}

/** Tailnet mode is on whenever the variable is set; set but empty or malformed stops startup, never falls back to the LAN. */
export function tailnetMode(env: string | undefined): string | undefined {
  return env === undefined ? undefined : tailnetOrigin(env);
}

/**
 * A MagicDNS name as people type or copy it ("Mac.tailnet.ts.net", with https://, a trailing slash, or the trailing dot
 * `tailscale status` prints) turned into the Serve origin, then held to the same strict check as the variable.
 */
export function magicDnsOrigin(name: string): string {
  const host = name.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/$/, "").replace(/\.$/, "");
  try { return tailnetOrigin(`https://${host}`); }
  catch { throw new Error(`--tailnet needs this Mac's full MagicDNS name, like mac.tailnet.ts.net; got ${JSON.stringify(name)}`); }
}

/** This Mac's MagicDNS name, from Tailscale itself, so `--tailnet` with no name just works. */
function detectMagicDns(): string {
  const name = JSON.parse(run(["tailscale", "status", "--json"]))?.Self?.DNSName;
  if (typeof name !== "string" || !name) throw new Error("Tailscale reported no MagicDNS name: --tailnet needs Tailscale running, signed in, with MagicDNS on");
  return name;
}

/**
 * What Tailscale Serve already does for this origin: "ok" when "/" proxies to our port, "missing" when nothing is
 * served there, otherwise why we must not touch it (someone else's handler, or Funnel making it public).
 */
export function serveState(status: any, origin: string, port: number): "ok" | "missing" | { conflict: string } {
  const key = `${new URL(origin).host}:443`;
  // Funnel on any port of this Mac could forward a public request to our port, so any Funnel at all is a no.
  const funnel = Object.entries(status?.AllowFunnel ?? {}).filter(([, on]) => on).map(([k]) => k);
  if (funnel.length) return { conflict: `Funnel is on (${funnel.join(", ")}), which could put the talk page on the public Internet; turn it off with \`tailscale funnel reset\`` };
  const handlers = status?.Web?.[key]?.Handlers;
  if (!handlers || !Object.keys(handlers).length) return "missing";
  // Exactly one handler: any other path on this name would sit beside the talk page and see its traffic.
  const root = Object.keys(handlers).length === 1 ? handlers["/"]?.Proxy : undefined;
  const want = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `${port}`]);
  if (root && want.has(String(root).replace(/\/$/, ""))) return "ok";
  return { conflict: `Tailscale Serve already serves something else on ${key} (${JSON.stringify(handlers)}); free it with \`tailscale serve reset\` or pick that port with AGENT_TALK_PHONE_PORT` };
}

/** Point Tailscale Serve (tailnet only, never Funnel) at our port, unless it already is. */
function serveNow(origin: string, port: number) {
  return serveState(JSON.parse(run(["tailscale", "serve", "status", "--json"]) || "{}"), origin, port);
}

/** Point Tailscale Serve at our port unless it already is; call after a serveNow() check that found no conflict. */
function ensureServe(origin: string, port: number): void {
  const state = serveNow(origin, port);
  if (typeof state === "object") throw new Error(state.conflict);
  if (state === "missing") { run(["tailscale", "serve", "--bg", String(port)]); console.log(`  Tailscale Serve: ${origin} → 127.0.0.1:${port} (tailnet only)`); }
}

/**
 * Proof that a server holds the phone key without the key ever being sent: it answers a fresh nonce with an HMAC of
 * it keyed by the token, which a stand-in listener on the port cannot make. Exported for tests.
 */
export function keyProof(secret: string, nonce: string): string {
  return createHmac("sha256", secret).update(`agent-talk-link:${nonce}`).digest("hex");
}

/** Whether the server on this port holds our key: the --link check before a key goes into a QR. Exported for tests. */
export async function holdsKey(url: string, secret: string): Promise<boolean> {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  const got = await fetch(url, { method: "POST", body: nonce, redirect: "manual", tls: { rejectUnauthorized: false }, signal: AbortSignal.timeout(3000) })
    .then(r => r.ok ? r.text() : "").catch(() => "");
  const [a, b] = [Buffer.from(got), Buffer.from(keyProof(secret, nonce))];
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/**
 * The phone server's options from its command line; the flag wins over AGENT_TALK_TAILNET_ORIGIN. Only the flag
 * manages Tailscale Serve and defaults to port 8444: the variable alone behaves exactly as before. Exported for tests.
 */
export function phoneArgs(argv: string[], env: Record<string, string | undefined> = process.env, detect = detectMagicDns):
  { origin?: string; port: number; setup: boolean; link: boolean; manageServe: boolean } {
  const at = argv.indexOf("--tailnet");
  let origin: string | undefined;
  if (at >= 0) {
    // `tailscale serve` always configures this Mac's own name, so a typed name must be that name, or the Funnel and
    // handler checks would look at one host while Serve changed another.
    const local = magicDnsOrigin(detect());
    const next = argv[at + 1];
    origin = next && !next.startsWith("--") ? magicDnsOrigin(next) : local;
    if (origin !== local) throw new Error(`--tailnet ${origin} is not this Mac; Tailscale says this Mac is ${local}`);
  } else origin = tailnetMode(env.AGENT_TALK_TAILNET_ORIGIN);
  const port = Number(env.AGENT_TALK_PHONE_PORT ?? (at >= 0 ? 8444 : 8443));
  return { origin, port, setup: argv.includes("--setup"), link: argv.includes("--link"), manageServe: at >= 0 };
}

if (import.meta.main) {
  const { origin: remoteOrigin, port: PORT, setup, link: linkOnly, manageServe } = phoneArgs(process.argv.slice(2));
  if (remoteOrigin && setup) throw new Error("Local CA setup is not available in Tailscale mode");
  const talkLink = (key: string, ip?: string) => `${remoteOrigin ?? `https://${ip}:${PORT}`}/#k=${key}`;
  const showLink = (link: string) => {
    console.log(`  talk:  ${link}`);
    console.log("        (scan once with the phone camera; it remembers the key. Treat the code like a password.)\n");
    console.log(renderUnicodeCompact(link, { border: 2 }));
  };
  if (linkOnly) {   // just the link and QR for a server that is already running, e.g. under launchd
    const ip = lanAddresses()[0];
    if (!remoteOrigin && !ip) { console.error("No LAN address: join Wi-Fi (or the phone's hotspot) first."); process.exit(1); }
    // The key only goes into a link whose address really leads to an agent-talk server: Serve (when used) must point
    // at our port, and what answers on that port must be our page, not some other app that took it over.
    if (remoteOrigin) {
      const state = serveState(JSON.parse(run(["tailscale", "serve", "status", "--json"]) || "{}"), remoteOrigin, PORT);
      if (state !== "ok") { console.error(typeof state === "object" ? state.conflict : `Tailscale Serve is not pointing ${remoteOrigin} at port ${PORT}; start the server with --tailnet first`); process.exit(1); }
    }
    if (!existsSync(join(STATE_DIR, "token"))) { console.error("No phone token yet: start the server once first."); process.exit(1); }
    const key = token();
    // Ask the exact address the link uses on the LAN; behind Serve, the loopback port Serve forwards to.
    if (!await holdsKey(remoteOrigin ? `http://127.0.0.1:${PORT}/whoami` : `https://${ip}:${PORT}/whoami`, key)) {
      console.error(`No agent-talk server holding this key is answering on port ${PORT}; start it first.`); process.exit(1);
    }
    showLink(talkLink(key, ip)); process.exit(0);
  }
  if (manageServe && remoteOrigin) {   // before binding: never listen while Funnel or another handler could route to us
    const state = serveNow(remoteOrigin, PORT);
    if (typeof state === "object") { console.error(state.conflict); process.exit(1); }
  }
  await preflight();
  const voiceNote = await checkVoice();
  const [earsId, brainId] = await Promise.all([earsModel(), brainModel()]);
  const addrs = remoteOrigin ? [] : lanAddresses();
  if (!remoteOrigin && !addrs.length) { console.error("No LAN address: join Wi-Fi (or the phone's hotspot) first."); process.exit(1); }
  const localCert = remoteOrigin ? undefined : certs(addrs);
  const secret = token();
  const hello = await cachedClip(PERSONA.catchphrase);
  console.log(`  ${voiceNote}`);
  console.log(`  ${personaLine()}`);
  { const n = hermesMismatch(); if (n) console.log(`  ${n}`); }   // Work mode's default brain is Hermes
  // Short spoken cues, made once (and cached across starts), so work mode never sits silent while tools run or an
  // approval waits; kept as base64, ready to send.
  const b64 = (w: Uint8Array) => Buffer.from(w.buffer, w.byteOffset, w.byteLength).toString("base64");
  const cues = { busy: b64(await cachedClip(CUES.busy)), approval: b64(await cachedClip(CUES.approval)) };
  for (const [id, b] of Object.entries(BRAINS)) { const why = b.missing(); if (why) console.log(`  ${id} brain is off: ${why}`); }
  Bun.serve({
    port: PORT, hostname: remoteOrigin ? "127.0.0.1" : "0.0.0.0",
    idleTimeout: 255, maxRequestBodySize: MAX_UPLOAD,
    ...(localCert ? { tls: { key: Bun.file(localCert.key), cert: Bun.file(localCert.crt) } } : {}),
    async fetch(req) {
      const { pathname } = new URL(req.url);
      const h = (body: BodyInit | null, init: ResponseInit = {}) =>
        new Response(body, { ...init, headers: { ...SECURITY_HEADERS, ...(init.headers as Record<string, string> ?? {}) } });
      if (pathname === "/" && req.method === "GET") return h(PAGE.replace("__BRAINS__", () => JSON.stringify(BRAINS)).replace("__NAME__", () => Bun.escapeHTML(PERSONA.name)), { headers: { "content-type": "text/html; charset=utf-8" } });
      if (!sameOrigin(req, remoteOrigin)) return h("forbidden", { status: 403 });
      if (pathname === "/whoami" && req.method === "POST") return h(keyProof(secret, (await req.text()).slice(0, 64)));
      if (!authorized(req, secret)) return h("unauthorized", { status: 401 });
      const session = (req.headers.get("x-agent-session") ?? "").slice(0, 64) || "default";
      if (pathname === "/hello") return h(hello, { headers: { "content-type": "audio/wav" } });
      if (pathname === "/approve" && req.method === "POST") {
        const { choice } = await req.json().catch(() => ({})) as { choice?: string };
        const r = await approve(String(choice)); return h(await r.text(), { status: r.status });
      }
      if (pathname === "/stop" && req.method === "POST") { const r = stop(); return h(await r.text(), { status: r.status }); }
      if (pathname === "/turn" && req.method === "POST") {
        if (Number(req.headers.get("content-length") ?? 0) > MAX_UPLOAD) return h("too large", { status: 413 });
        const audio = new Uint8Array(await req.arrayBuffer());
        if (audio.byteLength > MAX_UPLOAD) return h("too large", { status: 413 });
        const mode = req.headers.get("x-agent-mode") === "talk" ? "talk" : "work";
        const asked = req.headers.get("x-agent-brain");
        const brain: BrainId = isBrain(asked) ? asked : "hermes";
        const res = await turn(audio, session, mode, earsId, brainId, cues, brain);
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
        return res;
      }
      return h("not found", { status: 404 });
    },
  });
  const ip = addrs[0];
  // Only once we hold the port: pointing Serve at it first could expose whatever else was listening there.
  if (manageServe && remoteOrigin) {
    try { ensureServe(remoteOrigin, PORT); } catch (e) { console.error((e as Error).message); process.exit(1); }
  }
  console.log(`${PERSONA.name} is listening for your phone.`);
  showLink(talkLink(secret, ip));
  if (setup && localCert) {
    const { caDer, fingerprint } = localCert;
    Bun.serve({
      port: CA_PORT, hostname: "0.0.0.0",
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === "/agent-talk-ca.crt") return new Response(Bun.file(caDer), {
          headers: { "content-type": "application/x-x509-ca-cert", "content-disposition": 'attachment; filename="agent-talk-ca.crt"' } });
        return new Response(CA_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      },
    });
    console.log(`  setup: http://${ip}:${CA_PORT}/  (certificate download; stop with Ctrl-C and restart without --setup when done)`);
    console.log(`  CA SHA-256 fingerprint, compare on the phone:\n         ${fingerprint}`);
  }
}
