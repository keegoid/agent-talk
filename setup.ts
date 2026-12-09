#!/usr/bin/env bun
/**
 * One-minute persona setup: name, voice and personality, written to persona.json (owner-only).
 *
 *   bun setup.ts                      asks, and can play each personality introducing itself in your voice
 *   bun setup.ts --name Ada --user Sam --personality guide --voice fig_warm_deadpan [--adult] --yes
 *
 * Other fields already in persona.json (codeDirs, workNotes, catchphrase) are kept.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ADULT_PRESETS, PRESETS, STATE_DIR, presetText } from "./config.ts";

const BRAIN = process.env.AGENT_TALK_BRAIN ?? "http://127.0.0.1:8000";
const MOUTH = process.env.AGENT_TALK_MOUTH ?? "http://127.0.0.1:8880";
const FILE = process.env.AGENT_TALK_PERSONA ?? join(STATE_DIR, "persona.json");

/** One line per preset, shown in the picker. Exported for tests: every preset needs one. */
export const DESCRIPTIONS: Record<string, string> = {
  companion: "dry, warm, opinionated, good company (the default)",
  blackmarket: "battered black-market tech, proud of its dents, swears for punch",
  guide: "calm, patient teacher; clear explanations, no swearing",
  unfiltered: "adults only: no filter, dark humor, explicit content when you want it",
};

/** A flag's value; a flag given without one (followed by another flag, or last) counts as not given. */
const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); const v = i > 0 ? process.argv[i + 1] : undefined; return v && !v.startsWith("--") ? v : undefined; };
const flag = (k: string) => process.argv.includes(`--${k}`);
const ask = (q: string, fallback = "") => (flag("yes") ? fallback : (prompt(fallback ? `${q} [${fallback}]` : q) ?? "").trim() || fallback);

async function voices(): Promise<string[]> {
  try { return ((await (await fetch(`${MOUTH}/v1/health`, { signal: AbortSignal.timeout(3000) })).json()) as { voices?: string[] }).voices ?? []; }
  catch { return []; }
}

/** The preset introduces itself in two sentences, spoken in the chosen voice. Needs the brain and the mouth. */
async function sample(preset: string, name: string, user: string, voice: string, adult: boolean): Promise<void> {
  const models = await (await fetch(`${BRAIN}/v1/models`, { signal: AbortSignal.timeout(3000) })).json() as { data: { id: string }[] };
  const r = await fetch(`${BRAIN}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({ model: models.data[0]!.id, temperature: 0.8, max_tokens: 120, messages: [
      { role: "system", content: presetText(preset, { name, user, adult }) + "\n\nThis is spoken aloud: plain speech, no markdown or emoji." },
      { role: "user", content: `Introduce yourself to ${user} in two short sentences, in character.` }] }) });
  const text = String(((await r.json()) as any).choices[0].message.content ?? "").trim();
  console.log(`  ${preset}: "${text}"`);
  const wav = await fetch(`${MOUTH}/v1/audio/speech`, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({ model: "qwen3-tts", input: text, voice, response_format: "wav" }) });
  if (!wav.ok) { console.log(`  (could not speak it: mouth ${wav.status})`); return; }
  const f = join(tmpdir(), `agent-talk-sample-${crypto.randomUUID()}.wav`);
  writeFileSync(f, new Uint8Array(await wav.arrayBuffer()), { mode: 0o600 });
  try { await Bun.spawn(["afplay", f]).exited; } finally { rmSync(f, { force: true }); }
}

if (import.meta.main) {
  const old = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
  console.log(`agent-talk persona setup → ${FILE}\n`);

  const name = arg("name") ?? ask("What should your agent be called?", old.name ?? "Ada");
  const user = arg("user") ?? ask("And what should it call you?", old.user ?? "");
  if (!user) { console.error("A name for you is needed, so the agent knows who it is talking with."); process.exit(1); }

  const have = await voices();
  let voice = arg("voice") ?? old.voice ?? have[0] ?? "fig_warm_deadpan";
  if (!arg("voice") && have.length) {
    console.log(`\nVoices in agent-voice:\n${have.map((v, i) => `  ${i + 1}. ${v}`).join("\n")}`);
    const pick = ask("Voice (number or name)", voice);
    voice = have[Number(pick) - 1] ?? pick;
  } else if (!have.length) console.log(`\n(agent-voice is not answering, so the voice stays "${voice}"; change it in persona.json later.)`);
  if (have.length && !have.includes(voice)) {
    console.error(`"${voice}" is not an agent-voice voice (it has: ${have.join(", ")}).`); process.exit(1);
  }

  console.log(`\nPersonalities:\n${PRESETS.map((p, i) => `  ${i + 1}. ${p.padEnd(12)} ${DESCRIPTIONS[p] ?? ""}`).join("\n")}`);
  let adult = flag("adult") || old.adult === true;
  if (!flag("yes") && ask("Hear each one introduce itself first? (y/n)", "n").toLowerCase().startsWith("y")) {
    for (const p of PRESETS) {
      if (ADULT_PRESETS.has(p) && !adult) { console.log(`  ${p}: skipped (adults only)`); continue; }
      try { await sample(p, name, user, voice, adult); } catch (e) { console.log(`  ${p}: no sample (${String(e).slice(0, 80)}); the brain and the mouth must be running`); }
    }
  }
  // A personality of your own (text, or a Hermes key) is kept unless you pick a shipped one.
  const custom = old.personality !== undefined && !(typeof old.personality === "string" && PRESETS.includes(old.personality));
  const current = custom ? "keep" : typeof old.personality === "string" ? old.personality : "companion";
  const pickP = arg("personality") ?? ask(custom ? "Personality (number or name; Enter keeps your own)" : "Personality (number or name)", current);
  const personality = pickP === "keep" && custom ? old.personality : PRESETS[Number(pickP) - 1] ?? pickP;
  if (typeof personality === "string" && !(pickP === "keep" && custom) && !PRESETS.includes(personality)) {
    console.error(`No personality called "${personality}" (have: ${PRESETS.join(", ")}).`); process.exit(1);
  }
  if (typeof personality === "string" && ADULT_PRESETS.has(personality) && !adult) {
    const ok = ask(`"${personality}" is adults-only and includes explicit content. Are you 18 or older and want it? (yes/no)`, "no");
    if (ok.toLowerCase() !== "yes") { console.error("Kept out: pick another personality, or run again and answer yes."); process.exit(1); }
    adult = true;
  }

  const persona = { ...old, name, user, voice, personality, ...(adult ? { adult: true } : {}) };
  mkdirSync(dirname(FILE), { recursive: true, mode: 0o700 });
  // Written whole to a new owner-only file, then renamed into place: an interruption never leaves half a persona.
  // A symlinked persona.json is updated where it points; the temp file is created fresh ("wx"), never through a link.
  const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
  // Each hop is resolved against the real folder it sits in (so ".." after a linked folder lands right), and the
  // chain is followed to its end even when the final target does not exist yet.
  const real = (p: string) => { try { return join(realpathSync(dirname(p)), basename(p)); } catch { return p; } };
  let target = real(FILE);
  for (let hops = 0; isLink(target); hops++) {
    if (hops >= 40) { console.error(`${FILE}: too many symbolic links`); process.exit(1); }
    target = real(resolve(dirname(target), readlinkSync(target)));
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(persona, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(tmp, target);
  console.log(`\nSaved: ${name}, talking with ${user}, voice ${voice}, personality ${typeof personality === "string" ? personality : "your own (kept)"}.`);
  console.log("Start talking with: bun talk.ts   (or bun phone.ts for your phone)");
}
