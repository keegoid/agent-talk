#!/usr/bin/env bun
/**
 * One-command setup. Checks each piece agent-talk needs and offers options for anything missing, then names your
 * agent, picks its voice and personality, and runs a spoken self-test.
 *
 *   ./setup.sh                  start here on a fresh Mac (makes sure Bun is installed, then runs this)
 *   bun setup.ts                the same, once Bun is installed; safe to re-run, it only fixes what is missing
 *   bun setup.ts --check        report each piece and exit (non-zero if one is missing)
 *   bun setup.ts --dry-run      show what each option would run, without running it
 *   bun setup.ts --persona-only [--name Ada --user Sam --personality teacher|hermes:<key> --voice fig_warm_deadpan --adult --yes]
 *
 * Nothing large is installed without asking. --yes takes the persona defaults and skips missing pieces.
 * Other fields already in persona.json (codeDirs, workNotes, catchphrase) are kept.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { ADULT_PRESETS, DEFAULT_PRESET, PERSONA, PERSONA_FILE, PRESETS, STATE_DIR, canonicalPreset, hermesPersonalities } from "./config.ts";
import { brainModel, qwenStream, systemFor } from "./brain.ts";
import { ears, earsReady } from "./ears.ts";
import { synthesizeReply } from "./mouth.ts";   // not talk.ts: that one traps Ctrl-C, and setup must not

// Without a trailing slash, so "${BRAIN}/v1/models" is always one slash.
const base = (v: string | undefined, d: string) => (v ?? d).replace(/\/+$/, "");
const BRAIN = base(process.env.AGENT_TALK_BRAIN, "http://127.0.0.1:8000");
const MOUTH = base(process.env.AGENT_TALK_MOUTH, "http://127.0.0.1:8880");
const EARS = ears.url;
const FILE = PERSONA_FILE;
const HERE = import.meta.dir;
const HOME = homedir();

/** One line per preset, shown in the picker. Exported for tests: every preset needs one. */
export const DESCRIPTIONS: Record<string, string> = {
  companion: "dry, warm, opinionated, good company",
  blackmarket: "battered black-market tech, proud of its dents, swears for punch",
  teacher: "calm, patient teacher; clear explanations, no swearing",
  unfiltered: "adults only: no filter, dark humor, explicit content when you want it",
};

/** What gets installed or started, in one place so the README and the prompts agree. Exported for tests. */
export const SOURCES = {
  agentVoice: "https://github.com/keegoid/agent-voice",
  earsModel: "LiquidAI/LFM3-Omni-2B-MLX-4bit",
  brainModel: "mlx-community/Qwen3.6-35B-A3B-4bit",
  brainArgs: ["--enable-auto-tool-choice", "--tool-call-parser", "qwen", "--reasoning-parser", "qwen3",
    "--default-chat-template-kwargs", '{"enable_thinking":false}', "--stream-interval", "1"],
  brainMemoryGB: 48,
} as const;

/** A flag's value; a flag given without one (followed by another flag, or last) counts as not given. */
const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); const v = i > 0 ? process.argv[i + 1] : undefined; return v && !v.startsWith("--") ? v : undefined; };
const flag = (k: string) => process.argv.includes(`--${k}`);
const DRY = flag("dry-run");
const ask = (q: string, fallback = "") => (flag("yes") ? fallback : (prompt(fallback ? `${q} [${fallback}]` : q) ?? "").trim() || fallback);
/**
 * Numbered options; returns the chosen index. Enter takes the first. Anything else that is not a listed number is
 * asked again, never taken as a yes. With --yes or no input left at all, `skip` (the option that installs nothing)
 * is taken, wherever it sits in the list.
 */
function choose(q: string, options: string[], skip: number): number {
  console.log(`\n${q}\n${options.map((o, i) => `  ${i + 1}. ${o}`).join("\n")}`);
  if (flag("yes")) return skip;
  for (;;) {
    const raw = prompt("Choose [1]");
    if (raw === null) return skip;
    const t = raw.trim();
    if (t === "") return 0;
    const n = Number(t);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1;
    console.log(`  Type a number from 1 to ${options.length}, or press Enter for 1.`);
  }
}
const up = (url: string) => fetch(url, { signal: AbortSignal.timeout(3000) }).then(r => r.ok, () => false);
const parse = (url: string) => { try { return new URL(url); } catch { return null; } };
/** The port a server URL names (its scheme's default when none is written); NaN for a malformed URL. */
const portOf = (url: string) => { const u = parse(url); return u ? Number(u.port || (u.protocol === "https:" ? 443 : 80)) : NaN; };
/** The installers below serve plain HTTP at the root on this Mac; true when the URL agent-talk will use is one they can serve. */
const servable = (url: string) => { const u = parse(url); return !!u && u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname) && (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash; };
const isLocal = (url: string, port: number) => servable(url) && portOf(url) === port;
const elsewhere = (what: string, url: string, port: number) =>
  console.log(`\n${what} is set to ${url}, but setup's installer serves plain http://127.0.0.1:${port}. Start yours at ${url}, or unset the variable.`);

/** Runs a command with its output on screen, or only shows it under --dry-run. True when it succeeded. */
async function run(cmd: string[], opts: { cwd?: string } = {}): Promise<boolean> {
  console.log(`  $ ${cmd.join(" ")}`);
  if (DRY) return true;
  return (await Bun.spawn(cmd, { cwd: opts.cwd, stdio: ["inherit", "inherit", "inherit"] }).exited) === 0;
}

/** A LaunchAgent that keeps `cmd` running, now and after login, with its output in `log`. Exported for tests. */
export function plistXml(label: string, cmd: string[], log: string): string {
  const path = ["/opt/homebrew/bin", join(HOME, ".local/bin"), "/usr/local/bin", "/usr/bin", "/bin"].join(":");
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${esc(label)}</string>
  <key>ProgramArguments</key><array>${cmd.map(c => `<string>${esc(c)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${esc(path)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict></plist>
`;
}

/** Keeps a server running in the background, now and after login, as a LaunchAgent with logs in the state folder. */
async function launchAgent(name: string, cmd: string[]): Promise<boolean> {
  const label = `com.agent-talk.${name}`, plist = join(HOME, "Library/LaunchAgents", `${label}.plist`), log = join(STATE_DIR, "logs", `${name}.log`);
  console.log(`  writes ${plist} (logs: ${log})`);
  if (DRY) {
    console.log(plistXml(label, cmd, log).replace(/^/gm, "    "));
    console.log(`  $ launchctl bootout gui/$UID/${label}    (replaces an older copy, if any)\n  $ launchctl bootstrap gui/$UID ${plist}`);
    return true;
  }
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, plistXml(label, cmd, log));
  Bun.spawnSync(["launchctl", "bootout", `gui/${process.getuid!()}/${label}`]);   // replace an older copy, if any
  return run(["launchctl", "bootstrap", `gui/${process.getuid!()}`, plist]);
}

/** Starts a server now, in the background, until you log out; output goes to the state folder's logs. */
function startNow(name: string, cmd: string[]): boolean {
  const log = join(STATE_DIR, "logs", `${name}.log`);
  console.log(`  $ ${cmd.join(" ")} >> ${log} &`);
  if (DRY) return true;
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  Bun.spawn(cmd, { stdio: ["ignore", Bun.file(log), Bun.file(log)] }).unref();
  return true;
}

/** Waits for a server to answer, with a dot every 5 s; the first start of a model can take a while. */
async function waitFor(url: string, what: string, minutes: number): Promise<boolean> {
  if (DRY) return true;
  process.stdout.write(`  waiting for ${what}`);
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await Bun.sleep(5000)) {
    if (await up(url)) { console.log(" ✓"); return true; }
    process.stdout.write(".");
  }
  console.log(` not yet; check ${join(STATE_DIR, "logs")}`);
  return false;
}

const earsSnapshot = () => {
  const root = join(HOME, ".cache/huggingface/hub", `models--${SOURCES.earsModel.replace("/", "--")}`, "snapshots");
  try { return readdirSync(root).filter(n => !n.startsWith(".")).length > 0; } catch { return false; }
};

type Piece = { name: string; ok: () => Promise<boolean>; hint: string; fix: () => Promise<void> };

const PIECES: Piece[] = [
  {
    name: "tools (uv, sox, ffmpeg)",
    hint: "brew install uv sox ffmpeg",
    ok: async () => ["uv", "sox", "ffmpeg"].every(t => Bun.which(t)),
    async fix() {
      const missing = ["uv", "sox", "ffmpeg"].filter(t => !Bun.which(t));
      if (!Bun.which("brew")) { console.log(`  Homebrew is not installed: see https://brew.sh, then run setup again (missing: ${missing.join(", ")}).`); return; }
      if (choose(`Missing: ${missing.join(", ")}.`, ["Install them with Homebrew now", "Skip; I will install them myself"], 1) === 0)
        await run(["brew", "install", ...missing]);
    },
  },
  {
    name: `mouth (agent-voice at ${MOUTH})`,
    hint: `clone ${SOURCES.agentVoice} and run its setup/setup.sh`,
    ok: () => up(`${MOUTH}/v1/health`),
    async fix() {
      if (!isLocal(MOUTH, 8880)) return elsewhere("AGENT_TALK_MOUTH", MOUTH, 8880);
      const dir = join(dirname(HERE), "agent-voice");
      const pick = choose("The mouth (agent-voice, the voice agent-talk speaks with) is not running.", [
        `Install it now: ${existsSync(join(dir, ".git")) ? `use ${dir}` : `clone it to ${dir}`} and run its setup (about 8 GB of disk; it asks which voice)`,
        "Skip; I will install it myself",
      ], 1);
      if (pick !== 0) return;
      if (!existsSync(join(dir, ".git")) && !(await run(["git", "clone", SOURCES.agentVoice, dir]))) return;
      const cues = ask("Also give Claude Code spoken cues from the same voice? (y/n)", "n").toLowerCase().startsWith("y");
      await run([join(dir, "setup/setup.sh"), ...(cues ? [] : ["--no-claude"]), ...(DRY ? ["--dry-run"] : [])]);
    },
  },
  {
    name: `ears (${ears.backend === "whisper" ? "agent-voice Whisper" : "LFM3-Omni-2B"} at ${EARS})`,
    hint: ears.hint,
    ok: () => earsReady(),
    async fix() {
      if (ears.backend === "whisper") {
        if (!(await earsReady())) console.log(`  At ${EARS}, ${ears.hint}. Whisper loads on the first turn.`);
        return;
      }
      if (!isLocal(EARS, 8890)) return elsewhere("AGENT_TALK_EARS", EARS, 8890);
      const pick = choose("The ears (speech-to-text) are not running.", [
        "Keep them running in the background, now and after login (recommended)",
        "Start them now, until I log out",
        "Skip; I will run ./serve-ears.sh myself",
      ], 2);
      if (pick === 2) return;
      if (!Bun.which("uv")) { console.log("  The ears need uv (see tools above); run setup again once it is installed."); return; }
      if (!earsSnapshot() && !(await run(["uvx", "--from", "huggingface_hub", "hf", "download", SOURCES.earsModel]))) return;
      const cmd = [join(HERE, "serve-ears.sh")];
      if (pick === 0 ? await launchAgent("ears", cmd) : startNow("ears", cmd)) await waitFor(`${EARS}/v1/models`, "the ears", 5);
    },
  },
  {
    name: `brain (an OpenAI-compatible server at ${BRAIN})`,
    hint: `vllm-mlx serve ${SOURCES.brainModel} --port ${portOf(BRAIN)} ${SOURCES.brainArgs.join(" ")}`,
    ok: () => up(`${BRAIN}/v1/models`),
    async fix() {
      if (!servable(BRAIN)) return elsewhere("AGENT_TALK_BRAIN", BRAIN, portOf(BRAIN));
      const gb = Math.round(totalmem() / 2 ** 30), enough = gb >= SOURCES.brainMemoryGB;
      console.log(`\nThe brain is not running. This Mac has ${gb} GB of memory; the recommended local brain wants ${SOURCES.brainMemoryGB} GB or more.`);
      const install = `Install vllm-mlx and serve ${SOURCES.brainModel} (about 20 GB), kept running in the background`;
      const now = "The same, but only until I log out";
      const skip = "Skip; I run my own OpenAI-compatible server (set AGENT_TALK_BRAIN if it is not on :8000)";
      // Below the recommended memory, skipping (and serving a smaller model of your own) comes first.
      const order = enough ? [install + " (recommended)", now, skip] : [skip, install, now];
      const choice = order[choose("Brain:", order, order.indexOf(skip))]!;
      if (choice === skip) return;
      if (!Bun.which("uv")) { console.log("  The brain needs uv (see tools above); run setup again once it is installed."); return; }
      if (!Bun.which("vllm-mlx") && !(await run(["uv", "tool", "install", "vllm-mlx"]))) return;
      // Served on the port agent-talk will call (AGENT_TALK_BRAIN, or :8000), so the wait below and every turn find it.
      const cmd = [Bun.which("vllm-mlx") ?? join(HOME, ".local/bin/vllm-mlx"), "serve", SOURCES.brainModel, "--port", String(portOf(BRAIN)), ...SOURCES.brainArgs];
      console.log("  The first start downloads the model, which can take a while.");
      if (choice !== now ? await launchAgent("brain", cmd) : startNow("brain", cmd)) await waitFor(`${BRAIN}/v1/models`, "the brain", 60);
    },
  },
];

/** agent-voice's voices and the voice it speaks by default (its own default-voice setting). */
async function voices(): Promise<{ have: string[]; preferred?: string }> {
  try {
    const h = (await (await fetch(`${MOUTH}/v1/health`, { signal: AbortSignal.timeout(3000) })).json()) as { voices?: string[]; default_voice?: string };
    return { have: h.voices ?? [], preferred: h.default_voice };
  } catch { return { have: [] }; }
}

/**
 * The preset introduces itself, written live by the brain from the exact system prompt and call the talk loop uses
 * (systemFor + qwenStream), then spoken in the chosen voice: what you hear is what talk will sound like.
 */
/** Model text made safe to print: control characters (escape sequences included) become spaces. */
export const printable = (t: string): string => t.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");

/** A listed choice ("teacher" or "hermes:<key>") as a persona's personality value. */
export const asPersonality = (choice: string): string | { hermes: string } => (choice.startsWith("hermes:") ? { hermes: choice.slice(7) } : choice);

export async function previewText(preset: string, name: string, user: string, voice: string, adult: boolean): Promise<string> {
  const system = systemFor({ ...PERSONA, name, user, voice, adult, personality: asPersonality(preset) });
  let text = "";
  for await (const d of await qwenStream(await brainModel(), system, [{ role: "user", content: `Hi, I'm ${user}. Introduce yourself in two short sentences.` }])) text += d;
  text = text.trim();
  if (!text) throw new Error("the brain returned an empty reply");
  return text;
}

async function sample(preset: string, name: string, user: string, voice: string, adult: boolean): Promise<void> {
  const text = await previewText(preset, name, user, voice, adult);
  console.log(`  ${preset.replace(/^hermes:/, "")}: "${printable(text)}"`);   // the name the list shows
  // The talk loop's own speech call: one retry, then sentence by sentence if the mouth refuses the whole sample.
  let wav: Uint8Array;
  // A stalled mouth never hangs setup: the whole sample has two minutes.
  try { wav = (await synthesizeReply(text, voice, AbortSignal.timeout(120_000))).wav; } catch (e) { console.log(`  (could not speak it: ${printable(String(e).slice(0, 80))})`); return; }
  const f = join(tmpdir(), `agent-talk-sample-${crypto.randomUUID()}.wav`);
  writeFileSync(f, wav, { mode: 0o600 });
  try { await Bun.spawn(["afplay", f]).exited; } finally { rmSync(f, { force: true }); }
}

/** Name, voice and personality, written to persona.json (owner-only). Returns false when the user backed out. */
async function setupPersona(): Promise<boolean> {
  const old = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
  console.log(`\nYour agent → ${FILE}`);

  const name = arg("name") ?? ask("What should your agent be called?", old.name ?? "Ada");
  const user = arg("user") ?? ask("And what should it call you?", old.user ?? "");
  if (!user) { console.error("A name for you is needed, so the agent knows who it is talking with."); return false; }

  const { have, preferred } = await voices();
  let voice = arg("voice") ?? old.voice ?? [preferred, "fig_warm_deadpan"].find((v) => v && have.includes(v)) ?? have[0] ?? "fig_warm_deadpan";
  if (!arg("voice") && have.length) {
    if (!flag("yes")) console.log(`\nVoices in agent-voice:\n${have.map((v, i) => `  ${i + 1}. ${v}`).join("\n")}`);   // a menu only when someone will pick
    const pick = ask("Voice (number or name)", voice);
    voice = have[Number(pick) - 1] ?? pick;
  } else if (!have.length) console.log(`\n(agent-voice is not answering, so the voice stays "${voice}"; change it in persona.json later.)`);
  if (have.length && !have.includes(voice)) {
    console.error(`"${voice}" is not an agent-voice voice (it has: ${have.join(", ")}).`); return false;
  }

  // Hermes's own personalities are offered too, as hermes:<key>, so a Hermes user keeps one source of truth.
  // The shipped presets, plus the persona's own Hermes personality when it has one. Hermes's other personalities
  // (mostly its built-in text-chat novelties) stay typeable as hermes:<key> but are not listed.
  const hermes = hermesPersonalities().map(k => `hermes:${k}`);
  const oldHermes = typeof old.personality === "object" && old.personality?.hermes ? `hermes:${old.personality.hermes}` : null;
  const choices = [...PRESETS, ...(oldHermes ? [oldHermes] : [])];
  const label = (p: string) => (p.startsWith("hermes:") ? p.slice(7) : p);
  const width = Math.max(12, ...choices.map(p => label(p).length));
  const about = (p: string) => p.startsWith("hermes:") ? `your own, from Hermes${hermes.includes(p) ? "" : " (missing on this Mac)"} (current)`
    : `${DESCRIPTIONS[p] ?? ""}${p === DEFAULT_PRESET ? " (the default)" : ""}`;
  if (!flag("yes")) {   // a menu only when someone will pick; `persona teacher` just switches
    console.log(`\nPersonalities:\n${choices.map((p, i) => `  ${i + 1}. ${label(p).padEnd(width)} ${about(p)}`).join("\n")}`);
    if (hermes.some(h => h !== oldHermes)) console.log("  Or type hermes:<name> for another personality from ~/.hermes/config.yaml.");
  }
  let adult = flag("adult") || old.adult === true;
  if (!flag("yes") && ask("Hear each one introduce itself first? (y/n)", "n").toLowerCase().startsWith("y")) {
    for (const p of choices) {
      // Every listed personality plays, adults-only ones too: a two-sentence hello is not explicit, and choosing one
      // still asks for the adult confirmation below.
      try { await sample(p, name, user, voice, true); } catch (e) { const empty = /empty reply/.test(String(e)); console.log(`  ${p}: no sample (${printable(String(e).slice(0, 80))})${empty ? "; try again" : "; the brain and the mouth must be running"}`); }
    }
  }
  // Your own text is kept unless you pick a listed one; a Hermes key shows as hermes:<key>.
  const custom = typeof old.personality === "string" && !PRESETS.includes(canonicalPreset(old.personality));
  // A listed Hermes personality defaults to its menu number: its bare name could also be a preset's or a number.
  const current = custom ? "keep" : (oldHermes ? String(choices.indexOf(oldHermes) + 1) : null) ?? (typeof old.personality === "string" ? canonicalPreset(old.personality) : DEFAULT_PRESET);
  const pickP = arg("personality") ?? ask(custom ? "Personality (number or name; Enter keeps your own)" : "Personality (number or name)", current);
  // A number, then a preset or hermes:<key> as typed, then a listed Hermes one by its shown name.
  const preset = canonicalPreset(pickP);   // an old name like "guide" picks its preset ("teacher")
  const picked = choices[Number(pickP) - 1] ?? (PRESETS.includes(preset) ? preset : pickP.startsWith("hermes:") ? pickP : choices.find(c => label(c) === pickP) ?? pickP);
  let personality: string | { hermes: string };
  if (pickP === "keep" && custom) personality = old.personality;
  // Keeping the persona's own Hermes personality is always allowed, even where this machine's Hermes lacks it
  // (talk then falls back to the default and says so); switching to one needs Hermes to have it.
  else if (picked === oldHermes) personality = old.personality;
  else if (picked.startsWith("hermes:")) {
    if (!hermes.includes(picked)) { console.error(`Hermes has no personality "${picked.slice(7)}" (have: ${hermes.join(", ") || "none"}).`); return false; }
    personality = { hermes: picked.slice(7) };
  } else if (PRESETS.includes(picked)) personality = picked;
  else { console.error(`No personality called "${picked}" (have: ${choices.join(", ")}).`); return false; }
  if (typeof personality === "string" && ADULT_PRESETS.has(personality) && !adult) {
    const ok = ask(`"${personality}" is adults-only and includes explicit content. Are you 18 or older and want it? (yes/no)`, "no");
    if (ok.toLowerCase() !== "yes") { console.error("Kept out: pick another personality, or run again and answer yes."); return false; }
    adult = true;
  }

  const persona = { ...old, name, user, voice, personality, ...(adult ? { adult: true } : {}) };
  if (DRY) { console.log(`  would save: ${JSON.stringify(persona)}`); return true; }
  mkdirSync(dirname(FILE), { recursive: true, mode: 0o700 });
  const json = JSON.stringify(persona, null, 2) + "\n";
  const isLink = (() => { try { return lstatSync(FILE).isSymbolicLink(); } catch { return false; } })();
  if (isLink) {
    // A symlinked persona.json is written through the link, so the operating system follows the whole chain
    // exactly as every other reader of it does; no path is worked out by hand.
    writeFileSync(FILE, json, { mode: 0o600 });
    chmodSync(FILE, 0o600);                              // mode only applies to a new file; chmod follows the link
  } else {
    // A plain file is written whole to a fresh owner-only file ("wx": never through a planted link), then renamed
    // into place, so an interruption never leaves half a persona.
    const tmp = `${FILE}.${crypto.randomUUID()}.tmp`;
    writeFileSync(tmp, json, { mode: 0o600, flag: "wx" });
    renameSync(tmp, FILE);
  }
  console.log(`\nSaved: ${name}, talking with ${user}, voice ${voice}, personality ${typeof personality === "object" ? `hermes:${personality.hermes}` : pickP === "keep" && custom ? "your own (kept)" : personality}.`);
  return true;
}

if (import.meta.main) {
  // --check only reports, even next to --persona-only.
  if (flag("persona-only") && !flag("check")) process.exit((await setupPersona()) ? 0 : 1);

  console.log("agent-talk setup: checks each piece and offers options for anything missing. Safe to re-run.\n");
  const status = async () => Promise.all(PIECES.map(async p => ({ p, ok: await p.ok() })));
  for (const { p, ok } of await status()) console.log(`  ${ok ? "✓" : "✗"} ${p.name}${ok ? "" : `  (to do it yourself: ${p.hint})`}`);
  if (flag("check")) {
    const persona = existsSync(FILE);
    console.log(`  ${persona ? "✓" : "✗"} persona (${FILE})`);
    process.exit((await status()).every(s => s.ok) && persona ? 0 : 1);
  }

  for (const { p, ok } of await status()) {
    if (ok) continue;
    if (flag("yes")) { console.log(`\nSkipping ${p.name} (--yes never installs anything).`); continue; }
    await p.fix();
  }

  // A re-run keeps the agent you already have unless you ask to change it (bun setup.ts --persona-only does too).
  const existing = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : null;
  const keep = existing && !ask(`\nKeep your agent (${existing.name ?? "?"}, ${typeof existing.personality === "string" ? existing.personality : "your own personality"})? Enter keeps it, or type "change"`, "keep").toLowerCase().startsWith("c");
  if (!keep && !(await setupPersona())) process.exit(1);

  const ready = (await status()).every(s => s.ok);
  if (!ready) {
    console.log("\nSome pieces are still missing (above). Run setup again once they are in place, or check with: bun setup.ts --check");
    process.exit(1);
  }
  if (!DRY && !flag("yes") && ask("\nRun a spoken self-test now? (y/n)", "y").toLowerCase().startsWith("y")
    && !(await run(["bun", join(HERE, "talk.ts"), "--selftest"]))) {
    console.log("\nThe self-test failed (above). Fix what it names, then run: bun talk.ts --selftest");
    process.exit(1);
  }
  console.log("\nReady. Talk with: bun talk.ts   ·   from your phone: bun phone.ts   ·   change your agent: bun setup.ts --persona-only");
}
