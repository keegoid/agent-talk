/**
 * Who is talking, and with whom: one persona file, so the loop itself carries nothing personal.
 *
 *   ~/.agent-talk/persona.json   (or $AGENT_TALK_HOME/persona.json, or the file $AGENT_TALK_PERSONA names)
 *
 * {
 *   "name": "Ada",                         the agent's spoken name                       (default "Assistant")
 *   "user": "Sam",                         who it is talking with                         (default "the user")
 *   "voice": "fig_warm_deadpan",           agent-voice voice                              (default "fig_warm_deadpan")
 *   "personality": "blackmarket",          a preset from personalities/ (blackmarket, companion, guide,
 *                                          unfiltered), your own text ("You are ..."), or { "hermes": "<key>" }
 *                                          to read agent.personalities.<key> from ~/.hermes/config.yaml
 *                                                                                  (default "blackmarket")
 *   "adult": true,                         required for the adults-only "unfiltered" preset
 *   "catchphrase": "Ada here.",            spoken once at startup                         (default "<name> here.")
 *   "codeDirs": ["~/code", "~/work"],      where Work-mode agents start and Codex may write (required for
 *                                          Claude Code and Codex; never ~ itself, / or this state folder)
 *   "workNotes": "Extra context for Work mode, e.g. what speech-to-text tends to mangle."
 * }
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";

export const HOME = homedir();
/** State: the phone CA and certificates, the phone token, and persona.json. Owner-only. */
export const STATE_DIR = process.env.AGENT_TALK_HOME ?? join(HOME, ".agent-talk");

export type Persona = {
  name: string;
  user: string;
  voice: string;
  personality: string | { hermes: string };
  adult: boolean;
  catchphrase: string;
  codeDirs: string[];
  workNotes: string;
};

/** The personality a persona gets when it names none; the picker lists it first. */
export const DEFAULT_PRESET = "blackmarket";

const expand = (p: string) => (p === "~" ? HOME : p.startsWith("~/") ? join(HOME, p.slice(2)) : p);

function loadPersona(file = process.env.AGENT_TALK_PERSONA ?? join(STATE_DIR, "persona.json")): Persona {
  let raw: Partial<Persona> = {};
  if (existsSync(file)) raw = JSON.parse(readFileSync(file, "utf8"));
  const name = String(raw.name ?? "Assistant");
  return {
    name,
    user: String(raw.user ?? "the user"),
    voice: String(raw.voice ?? "fig_warm_deadpan"),
    personality: raw.personality ?? DEFAULT_PRESET,
    adult: raw.adult === true,
    catchphrase: String(raw.catchphrase ?? `${name} here.`),
    codeDirs: (Array.isArray(raw.codeDirs) ? raw.codeDirs : []).map(String).map(expand).map(d => resolve(d)),
    workNotes: String(raw.workNotes ?? ""),
  };
}

export const PERSONA = loadPersona();

/** Ready-made personalities shipped in personalities/<name>.md; {name} and {user} are filled in from the persona. */
const PRESET_DIR = join(import.meta.dir, "personalities");
/** The default first, then the rest by name. */
export const PRESETS = readdirSync(PRESET_DIR).filter(f => f.endsWith(".md")).map(f => f.slice(0, -3))
  .sort((a, b) => (a === DEFAULT_PRESET ? -1 : b === DEFAULT_PRESET ? 1 : a.localeCompare(b)));
/** Presets that are adults-only: a persona must say "adult": true to use them. */
export const ADULT_PRESETS = new Set(["unfiltered"]);

export function presetText(preset: string, p: Pick<Persona, "name" | "user" | "adult"> = PERSONA): string {
  if (ADULT_PRESETS.has(preset) && !p.adult)
    throw new Error(`the "${preset}" personality is adults-only: add "adult": true to persona.json to use it`);
  return readFileSync(join(PRESET_DIR, `${preset}.md`), "utf8").replace(/\{(name|user)\}/g, (_, k: string) => (k === "name" ? p.name : p.user)); // one pass: names stay literal
}

/** Who is talking, as one line for the startup log: the persona's name and the personality it picked. */
export function personaLine(p: Persona = PERSONA): string {
  const pick = typeof p.personality === "string" ? (PRESETS.includes(p.personality) ? p.personality : "custom personality") : `${p.personality.hermes} (from Hermes)`;
  return `persona: ${p.name} · ${pick}`;
}

/** The personality text: a preset, inline text, or read from Hermes so a Hermes user keeps one source of truth. */
export function personalityText(p: Persona = PERSONA): string {
  if (typeof p.personality === "string") return PRESETS.includes(p.personality) ? presetText(p.personality, p) : p.personality;
  const key = p.personality.hermes;
  const cfg = Bun.YAML.parse(readFileSync(join(HOME, ".hermes/config.yaml"), "utf8")) as any;
  const text = cfg?.agent?.personalities?.[key];
  if (!text) throw new Error(`personality "${key}" missing from ~/.hermes/config.yaml agent.personalities`);
  return String(text);
}

const inside = (child: string, parent: string) => { const r = relative(parent, child); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };

/**
 * Why these code folders are unsafe to hand a coding agent, or null when they are fine. An agent may write
 * there, so a folder that is home itself, contains home, or holds this state (CA key, token, persona) is refused.
 */
export function codeDirsProblem(dirs: string[] = PERSONA.codeDirs, state = resolve(STATE_DIR)): string | null {
  if (!dirs.length) return "set codeDirs in persona.json to the folders the agent may work in";
  for (const d of dirs) {
    if (inside(HOME, d)) return `codeDirs may not be ${d}: it contains the whole home folder`;
    if (inside(state, d)) return `codeDirs may not be ${d}: it contains agent-talk's private state (${state})`;
    if (!existsSync(d)) return `codeDirs folder ${d} does not exist`;
  }
  return null;
}
