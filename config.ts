/**
 * Who is talking, and with whom: one persona file, so the loop itself carries nothing personal.
 *
 *   ~/.agent-talk/persona.json   (or $AGENT_TALK_HOME/persona.json, or the file $AGENT_TALK_PERSONA names; a profile
 *                                folder run with `agent-talk --profile <dir>` is <dir>/persona.json)
 *
 * {
 *   "name": "Ada",                         the agent's spoken name                       (default "Assistant")
 *   "user": "Sam",                         who it is talking with                         (default "the user")
 *   "voice": "fig_warm_deadpan",           agent-voice voice                              (default "fig_warm_deadpan")
 *   "personality": "blackmarket",          a preset from personalities/ (blackmarket, companion, guide,
 *                                          unfiltered), your own text ("You are ..."), or { "hermes": "<key>" }
 *                                          to read agent.personalities.<key> from ~/.hermes/config.yaml (a key
 *                                          Hermes does not have falls back to the default, with a warning)
 *                                                                                  (default "blackmarket")
 *   "home": "~/.ada-talk",                 where this persona's state lives: phone CA, token, cues, logs; a
 *                                          relative path is from this file's folder ($AGENT_TALK_HOME wins;
 *                                          required in a --profile folder)           (default ~/.agent-talk)
 *   "adult": true,                         required for the adults-only "unfiltered" preset
 *   "catchphrase": "Ada here.",            spoken once at startup                         (default "<name> here.")
 *   "codeDirs": ["~/code", "~/work"],      where Work-mode agents start and Codex may write (required for
 *                                          Claude Code and Codex; never ~ itself, / or this state folder)
 *   "workNotes": "Extra context for Work mode, e.g. what speech-to-text tends to mangle."
 * }
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";

export const HOME = homedir();
const expand = (p: string) => (p === "~" ? HOME : p.startsWith("~/") ? join(HOME, p.slice(2)) : p);
const DEFAULT_HOME = join(HOME, ".agent-talk");

/**
 * The one place the state folder is decided: $AGENT_TALK_HOME, else the persona's "home" (relative to the persona
 * file, never to where you launched), else ~/.agent-talk. The CLI checks a profile with this same function, so the
 * folder it approves is the folder a launch uses.
 */
export function stateDirFor(personaFile: string | null, raw: Record<string, unknown>, env: Record<string, string | undefined> = process.env): string {
  const fromEnv = env.AGENT_TALK_HOME?.trim();
  if (fromEnv) return resolve(expand(fromEnv));
  const h = typeof raw.home === "string" ? raw.home.trim() : "";
  return h && personaFile ? resolve(dirname(resolve(personaFile)), expand(h)) : DEFAULT_HOME;
}

/** Whether a state folder is the default install's, or home itself; compared on real paths, so an alias counts. */
export function sharesDefaultState(dir: string): boolean {
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  return [DEFAULT_HOME, HOME].map(real).includes(real(dir));
}

/** The persona file this run uses. */
export const PERSONA_FILE = process.env.AGENT_TALK_PERSONA ?? join(stateDirFor(null, {}), "persona.json");
const RAW: Record<string, unknown> = existsSync(PERSONA_FILE) ? JSON.parse(readFileSync(PERSONA_FILE, "utf8")) : {};
/** State: the phone CA and certificates, the phone token, cues and logs. Owner-only. A persona may name its own. */
export const STATE_DIR = stateDirFor(PERSONA_FILE, RAW);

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

function loadPersona(): Persona {
  const raw = RAW as Partial<Persona>;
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

/** ~/.hermes/config.yaml, parsed; null when Hermes is not installed or the file does not parse. */
export function hermesConfig(): any {
  try { return Bun.YAML.parse(readFileSync(join(HOME, ".hermes/config.yaml"), "utf8")); } catch { return null; }
}

/** The personalities Hermes has (agent.personalities), for the picker. */
export const hermesPersonalities = (cfg: any = hermesConfig()): string[] =>
  Object.keys(cfg?.agent?.personalities ?? {}).filter(k => hermesText(k, cfg) !== null);   // only ones that will load

/** One Hermes personality's text: an own string property only, so a key like "toString" is never inherited text. */
export function hermesText(key: string, cfg: any = hermesConfig()): string | null {
  const all = cfg?.agent?.personalities;
  if (!all || typeof all !== "object" || !Object.hasOwn(all, key)) return null;
  return typeof all[key] === "string" && all[key].trim() ? all[key] : null;
}

/** Who is talking, as one line for the startup log: the persona's name and the personality it picked. */
export function personaLine(p: Persona = PERSONA, cfg: any = hermesConfig()): string {
  const h = typeof p.personality === "object" ? p.personality.hermes : null;
  const pick = h !== null ? (hermesText(h, cfg) !== null ? `${h} (from Hermes)` : `${DEFAULT_PRESET} (Hermes has no "${h}")`)
    : PRESETS.includes(p.personality as string) ? p.personality : "custom personality";
  return `persona: ${p.name} · ${pick}`;
}

/**
 * Work mode with Hermes speaks as Hermes's own display.personality, not the persona's; a note when they differ,
 * so the startup log never claims one personality while another answers. Null when they agree or Hermes has none.
 */
export function hermesMismatch(p: Persona = PERSONA, cfg: any = hermesConfig()): string | null {
  const shown = cfg?.display?.personality;
  if (!shown || shown === "none") return null;
  if (typeof p.personality === "object" && p.personality.hermes === shown) return null;
  return `note: Work mode with Hermes speaks as Hermes's "${shown}" (display.personality in ~/.hermes/config.yaml), not this persona's personality`;
}

/** The personality text: a preset, inline text, or read from Hermes so a Hermes user keeps one source of truth. */
export function personalityText(p: Persona = PERSONA): string {
  if (typeof p.personality === "string") return PRESETS.includes(p.personality) ? presetText(p.personality, p) : p.personality;
  const key = p.personality.hermes;
  const text = hermesText(key);
  if (text !== null) return text;
  // A persona carried to a machine without that Hermes personality still talks, as the default, and says so.
  console.error(`personality "${key}" is not in ~/.hermes/config.yaml agent.personalities; using "${DEFAULT_PRESET}"`);
  return presetText(DEFAULT_PRESET, p);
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
