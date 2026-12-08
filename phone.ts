#!/usr/bin/env bun
/**
 * agent-talk phone — talk with your agent from a phone browser on the same Wi-Fi, no Internet needed.
 *
 *   bun phone.ts            serve the talk page on https://<mac-ip>:8443
 *   bun phone.ts --setup    also serve the one-time certificate download on http://<mac-ip>:8080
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
import { timingSafeEqual } from "node:crypto";
import { homedir, hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { renderUnicodeCompact } from "uqr";
import {
  BRAIN, SYSTEM, WORK, brainModel, checkVoice, speechQueue, voiceNote, catchphrase, cutSentences, deltas, earsModel, forSpeech, preflight, synthesize, transcribe,
isIdentityLine,
} from "./talk.ts";
import { PERSONA, STATE_DIR } from "./config.ts";
import { BRAINS, brainMissing, forgetThread, isBrain, runAgent, type BrainId } from "./brains.ts";

const PORT = Number(process.env.AGENT_TALK_PHONE_PORT ?? 8443);
const CA_PORT = Number(process.env.AGENT_TALK_CA_PORT ?? 8080);
const DIR = STATE_DIR;
export const MAX_UPLOAD = 4 * 1024 * 1024;   // ~60 s of phone Opus is ~0.5 MB
const MAX_SESSIONS = 8;

/** The Mac's LAN IPv4 addresses (Wi-Fi, Ethernet, a phone hotspot), never loopback. */
export function lanAddresses(): string[] {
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
export const NAME_CONSTRAINTS = "nameConstraints=critical," + [
  "permitted;IP:10.0.0.0/255.0.0.0", "permitted;IP:172.16.0.0/255.240.0.0", "permitted;IP:192.168.0.0/255.255.0.0",
  "permitted;IP:127.0.0.0/255.0.0.0", "permitted;DNS:localhost", "permitted;DNS:local",
].join(",");

/** One CA (installed on the phone once), a server cert per start for today's addresses. */
export function certs(addrs: string[], dir = DIR) {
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
export function token(dir = DIR): string {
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
export function sameOrigin(req: Request): boolean {
  if (req.headers.get("sec-fetch-site") === "cross-site") return false;
  const origin = req.headers.get("origin");
  return !origin || origin === `https://${req.headers.get("host")}`;
}

/** Only the containers phone browsers record in; anything else is refused before ffmpeg sees it. */
export function demuxerFor(b: Uint8Array): string | null {
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "matroska";       // webm
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return "ogg";            // OggS
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return "mp4";            // ....ftyp
  return null;
}

/** Decode phone audio to 16 kHz mono WAV: one format, local files only, 60 s and 2.5 MB max, 15 s budget. */
async function decode(src: string, wav: string, demuxer: string): Promise<boolean> {
  const p = Bun.spawn(["ffmpeg", "-nostdin", "-v", "error", "-y", "-protocol_whitelist", "file", "-f", demuxer, "-i", src,
    "-t", "60", "-ac", "1", "-ar", "16000", "-sample_fmt", "s16", "-fs", "2500000", wav], { stdout: "ignore", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), 15_000);
  const code = await p.exited;
  clearTimeout(timer);
  if (code !== 0) console.error(`ffmpeg: ${await new Response(p.stderr).text()}`);
  return code === 0;
}

type Turn = { role: "user" | "assistant"; content: string };
const sessions = new Map<string, Turn[]>();
function historyFor(id: string): Turn[] {
  let h = sessions.get(id);
  if (!h) {
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
    sessions.set(id, (h = []));
  }
  return h;
}
let turns = 0, busy = false;

// ---- Work mode: the same Hermes agent as the CLI (tools, files, skills, memory) via its loopback API server.
export const HERMES = process.env.AGENT_TALK_HERMES_URL ?? "http://127.0.0.1:8642";
const WORK_INSTRUCTIONS =
  `This turn is spoken aloud to ${PERSONA.user} through a phone, so the reply is heard instead of read. ` +
  `Do the real work with your tools as usual. Anything about this Mac (paths, the working directory, files, processes, time, what is installed) you check with a tool before answering, never from memory or a guess; this is a Mac, and home is ${homedir()}. Then answer in one to three short, plain spoken sentences with the result: ` +
  "no markdown, lists, tables, code, file dumps, identity line, or closer line. If there is detail worth reading, say it is on the screen. " +
  `The words come through speech-to-text, so names may be mangled. Code lives in ${PERSONA.codeDirs.join(" and ")}: ` +
  "look there first, and never search the whole home folder or ~/Library, which trips macOS privacy prompts nobody is at the Mac to answer." +
  (PERSONA.workNotes ? " " + PERSONA.workNotes : "");
const TALK_NOTE = "\n- In this mode you have no tools and cannot see files or run anything; if asked for real work, say to flip the switch to Work.";

/** Hermes's API key, read from its own .env at startup and never logged. */
function hermesKey(): string | null {
  try { return readFileSync(join(homedir(), ".hermes/.env"), "utf8").match(/^API_SERVER_KEY=(.+)$/m)?.[1].trim() ?? null; }
  catch { return null; }
}
const HERMES_KEY = hermesKey();
const hermesHeaders = () => ({ authorization: `Bearer ${HERMES_KEY}`, "content-type": "application/json" });

/** The gateway auto-exits when idle; wake it on demand. */
async function ensureHermes(): Promise<boolean> {
  const up = async () => { try { return (await fetch(`${HERMES}/health`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; } };
  if (await up()) return true;
  const p = Bun.spawn(["hermes", "gateway", "ensure", "--json", "--timeout", "60"], { stdout: "ignore", stderr: "ignore" });
  await p.exited;
  return up();
}

/** What the agent is doing right now in work mode, so the phone can approve or stop it (a Hermes run or a CLI agent). */
let current: { runId?: string; abort?: AbortController; approval?: { prompt_id: string; execution_generation: number } } | null = null;


/**
 * Turns a growing reply into speakable sentences: fenced code is never read aloud, the 🗣️ closer
 * (a summary of what was just said) and Hermes's identity line are dropped.
 */
export function speechFilter() {
  let full = "", consumed = 0;
  const clean = () => full.replace(/```[\s\S]*?(```|$)/g, " It is on your screen. ").split("🗣️")[0];
  const pick = (s: string[]) => s.map(x => x.replace(/\s+/g, " ").trim()).filter(x => x && !isIdentityLine(x));
  return {
    push(delta: string): string[] {
      full += delta;
      const pending = clean().slice(consumed);
      const [sentences, rest] = cutSentences(pending);
      consumed += pending.length - rest.length;
      return pick(sentences);
    },
    flush(): string[] { const rest = clean().slice(consumed); consumed += rest.length; return pick(rest.trim() ? [rest] : []); },
    get text() { return full; },
  };
}

/** One spoken turn: phone audio in, NDJSON out (heard, tool/approval notes, audio per sentence in order, reply). */
async function turn(audio: Uint8Array, session: string, mode: "work" | "talk", earsId: string, brainId: string,
  cues: { busy: string; approval: string }, brain: BrainId = "hermes"): Promise<Response> {
  const missing = mode === "work" ? brainMissing(brain) : null;
  if (missing) return new Response(missing, { status: 503 });
  const demuxer = demuxerFor(audio);
  if (!demuxer) return new Response("unsupported audio", { status: 415 });
  if (busy) return new Response("still answering", { status: 429 });
  busy = true;
  const t0 = performance.now();
  const n = ++turns;
  const src = join(WORK, `phone-${n}.in`), wav = join(WORK, `phone-${n}.wav`);
  const temp = [src, wav];
  const cleanup = () => { for (const f of temp) rmSync(f, { force: true }); busy = false; current = null; };
  writeFileSync(src, audio);
  if (!(await decode(src, wav, demuxer))) { cleanup(); return new Response("could not read that audio", { status: 400 }); }

  const history = historyFor(session);
  const enc = new TextEncoder();
  const secs = (t: number) => Number(((t - t0) / 1000).toFixed(2));
  const body = new ReadableStream({
    // The phone hung up or lost Wi-Fi: stop the Hermes run so it does not keep working unseen.
    cancel() { if (current) void stop(); },
    async start(ctl) {
      const send = (o: object) => { try { ctl.enqueue(enc.encode(JSON.stringify(o) + "\n")); } catch { /* phone went away */ } };
      // One voice model, as few calls as possible (each call can shift the voice slightly), sent the moment ready.
      let said = 0, n = 0, tFirstAudio = 0;
      const sendWav = (path: string, text: string, i: number) => {
        if (!tFirstAudio) tFirstAudio = performance.now();
        send({ type: "audio", n: i, text, wav: Buffer.from(readFileSync(path)).toString("base64") });
      };
      const mouth = speechQueue(async text => {
        const i = n++;
        const { path } = await synthesize(text, i);
        temp.push(path);
        sendWav(path, text, i);
        rmSync(path, { force: true });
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
        if (!heard) { send({ type: "done" }); return; }
        const speech = speechFilter();
        let reply = "";

        if (mode === "talk") {
          history.push({ role: "user", content: heard });
          const r = await fetch(`${BRAIN}/v1/chat/completions`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: brainId, stream: true, temperature: 0.8, max_tokens: 400,
              messages: [{ role: "system", content: SYSTEM + TALK_NOTE }, ...history.slice(-20)] }),
          });
          if (!r.ok || !r.body) throw new Error(`brain ${r.status}`);
          for await (const delta of deltas(r.body)) speech.push(delta).forEach(say);
          speech.flush().forEach(say);
          reply = speech.text.trim();
          history.push({ role: "assistant", content: reply });
        } else if (brain !== "hermes") {
          // Claude Code or Codex: the same spoken-turn rules, their own tools and permissions.
          const abort = new AbortController();
          current = { abort };
          let cued = false, failed = false;
          for await (const ev of runAgent(brain, heard, session, WORK_INSTRUCTIONS, abort.signal)) {
            if (ev.type === "delta") speech.push(ev.text).forEach(say);
            else if (ev.type === "tool") {
              send({ type: "tool", tool: ev.tool, preview: ev.preview.slice(0, 160) });
              console.log(`      ⚙ ${ev.tool}: ${ev.preview.slice(0, 120)}`);
              if (!cued && said === 0) { cued = true; cue(cues.busy, "One sec."); }
            } else { failed = !!ev.failed; reply = (ev.text || speech.text).trim(); }
          }
          speech.flush().forEach(say);
          if (!reply) reply = speech.text.trim() || (abort.signal.aborted ? "Stopped." : failed ? "That run failed." : "");
          if (said === 0 && reply) say(reply.split("🗣️")[0]);
        } else {
          if (!HERMES_KEY) throw new Error("API_SERVER_KEY missing from ~/.hermes/.env");
          if (!(await ensureHermes())) throw new Error("Hermes gateway did not come up");
          const r = await fetch(`${HERMES}/v1/runs`, { method: "POST", headers: hermesHeaders(),
            body: JSON.stringify({ input: heard, session_id: `agent-talk-phone-${session}`, instructions: WORK_INSTRUCTIONS }) });
          if (!r.ok) throw new Error(`hermes runs ${r.status}: ${await r.text()}`);
          const { run_id } = await r.json() as { run_id: string };
          current = { runId: run_id };
          const ev = await fetch(`${HERMES}/v1/runs/${run_id}/events`, { headers: hermesHeaders() });
          if (!ev.ok || !ev.body) throw new Error(`hermes events ${ev.status}`);
          const reader = ev.body.pipeThrough(new TextDecoderStream()).getReader();
          let buf = "", cued = false, ended = false;
          for (let c = await reader.read(); !c.done && !ended; c = await reader.read()) {
            buf += c.value;
            const lines = buf.split("\n"); buf = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.startsWith("data:")) continue;
              let d: any; try { d = JSON.parse(line.slice(5)); } catch { continue; }
              switch (d.event) {
                case "message.delta": speech.push(String(d.delta ?? "")).forEach(say); break;
                case "tool.started":
                  send({ type: "tool", tool: d.tool, preview: String(d.preview ?? "").slice(0, 160) });
                  console.log(`      ⚙ ${d.tool}: ${String(d.preview ?? "").slice(0, 120)}`);
                  if (!cued && said === 0) { cued = true; cue(cues.busy, "One sec."); }
                  break;
                case "approval.request":
                  current = { runId: run_id, approval: { prompt_id: d.prompt_id, execution_generation: d.execution_generation } };
                  send({ type: "approval", command: String(d.command ?? "").slice(0, 400), description: d.description ?? "" });
                  console.log(`      ⏸ approval needed: ${d.command}`);
                  cue(cues.approval, "I need your OK on your screen.");
                  break;
                case "approval.settled": if (current) current.approval = undefined; send({ type: "approval.settled" }); break;
                case "run.completed": reply = String(d.output ?? speech.text).trim(); ended = true; break;
                case "run.failed": case "run.cancelled": case "run.error":
                  reply = speech.text.trim() || (d.event === "run.cancelled" ? "Stopped." : "That run failed.");
                  if (d.event !== "run.cancelled") console.error(`hermes: ${JSON.stringify(d).slice(0, 300)}`);
                  ended = true; break;
              }
            }
          }
          try { await reader.cancel(); } catch { /* closed */ }
          speech.flush().forEach(say);
          if (said === 0 && reply) say(reply.split("🗣️")[0]);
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
  const a = current?.approval;
  if (!current?.runId || !a) return new Response("nothing waiting", { status: 409 });
  const r = await fetch(`${HERMES}/v1/runs/${current.runId}/approval`, { method: "POST", headers: hermesHeaders(),
    body: JSON.stringify({ request_id: a.prompt_id, execution_generation: a.execution_generation, choice }) });
  console.log(`      ${choice === "once" ? "✔ allowed once" : "✖ denied"} from the phone (${r.status})`);
  return new Response(r.ok ? "ok" : "refused", { status: r.ok ? 200 : 409 });
}

async function stop(): Promise<Response> {
  if (!current) return new Response("nothing running", { status: 409 });
  if (current.abort) { current.abort.abort(); console.log("      ■ stop requested from the phone"); return new Response("stopping"); }
  const r = await fetch(`${HERMES}/v1/runs/${current.runId}/stop`, { method: "POST", headers: hermesHeaders() });
  console.log(`      ■ stop requested from the phone (${r.status})`);
  return new Response(r.ok ? "stopping" : "refused", { status: r.ok ? 200 : 409 });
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

if (import.meta.main) {
  await preflight();
  await checkVoice();
  const earsId = earsModel(), brainId = await brainModel();
  const addrs = lanAddresses();
  if (!addrs.length) { console.error("No LAN address: join Wi-Fi (or the phone's hotspot) first."); process.exit(1); }
  const { key, crt, caDer, fingerprint } = certs(addrs);
  const secret = token();
  const hello = (await synthesize(catchphrase(), 0)).path;
  console.log(`  ${voiceNote()}`);
  // Short spoken cues, made once, so work mode never sits silent while tools run or an approval waits.
  const cues = { busy: (await synthesize("One sec.", 0)).path, approval: (await synthesize("I need your OK on your screen.", 0)).path };
  if (!HERMES_KEY) console.log("  work mode is off: add API_SERVER_KEY to ~/.hermes/.env");
  const setup = process.argv.includes("--setup");

  Bun.serve({
    port: PORT, hostname: "0.0.0.0", idleTimeout: 255, maxRequestBodySize: MAX_UPLOAD,
    tls: { key: Bun.file(key), cert: Bun.file(crt) },
    async fetch(req) {
      const { pathname } = new URL(req.url);
      const h = (body: BodyInit | null, init: ResponseInit = {}) =>
        new Response(body, { ...init, headers: { ...SECURITY_HEADERS, ...(init.headers as Record<string, string> ?? {}) } });
      if (pathname === "/" && req.method === "GET") return h(PAGE.replace("__BRAINS__", JSON.stringify(BRAINS)).replace("__NAME__", PERSONA.name.replace(/[<>&"']/g, "")), { headers: { "content-type": "text/html; charset=utf-8" } });
      if (!sameOrigin(req)) return h("forbidden", { status: 403 });
      if (!authorized(req, secret)) return h("unauthorized", { status: 401 });
      const session = (req.headers.get("x-agent-session") ?? "").slice(0, 64) || "default";
      if (pathname === "/hello") return h(Bun.file(hello), { headers: { "content-type": "audio/wav" } });
      if (pathname === "/reset" && req.method === "POST") {
        sessions.delete(session); for (const b of Object.keys(BRAINS) as BrainId[]) forgetThread(b, session); return h("ok");
      }
      if (pathname === "/approve" && req.method === "POST") {
        const { choice } = await req.json().catch(() => ({})) as { choice?: string };
        const r = await approve(String(choice)); return h(await r.text(), { status: r.status });
      }
      if (pathname === "/stop" && req.method === "POST") { const r = await stop(); return h(await r.text(), { status: r.status }); }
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
  const link = `https://${ip}:${PORT}/#k=${secret}`;
  console.log(`${PERSONA.name} is listening for your phone.\n  talk:  ${link}`);
  console.log("        (scan once with the phone camera; it remembers the key. Treat the code like a password.)\n");
  console.log(renderUnicodeCompact(link, { border: 2 }));
  if (setup) {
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
