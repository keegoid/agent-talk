/**
 * Who is talking, and with whom: one persona file, so the loop itself carries nothing personal.
 *
 *   ~/.agent-talk/persona.json   (or $AGENT_TALK_HOME/persona.json, or the file $AGENT_TALK_PERSONA names)
 *
 * {
 *   "name": "Ada",                         the agent's spoken name                       (default "Assistant")
 *   "user": "Sam",                         who it is talking with                         (default "the user")
 *   "voice": "fig_warm_deadpan",           agent-voice voice; clone it for a steady voice  (default "fig_warm_deadpan")
 *   "personality": "You are ...",          system prompt text, or { "hermes": "<key>" } to read
 *                                          agent.personalities.<key> from ~/.hermes/config.yaml
 *   "catchphrase": "Ada here.",            spoken once at startup                         (default "<name> here.")
 *   "codeDirs": ["~/code", "~/work"],      where Work-mode agents start and may write     (default ["~"])
 *   "workNotes": "Extra context for Work mode, e.g. what speech-to-text tends to mangle."
 * }
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HOME = homedir();
/** State: the phone CA and certificates, the phone token, and persona.json. Owner-only. */
export const STATE_DIR = process.env.AGENT_TALK_HOME ?? join(HOME, ".agent-talk");

export type Persona = {
  name: string;
  user: string;
  voice: string;
  personality: string | { hermes: string };
  catchphrase: string;
  codeDirs: string[];
  workNotes: string;
};

const expand = (p: string) => (p === "~" ? HOME : p.startsWith("~/") ? join(HOME, p.slice(2)) : p);

export function loadPersona(file = process.env.AGENT_TALK_PERSONA ?? join(STATE_DIR, "persona.json")): Persona {
  let raw: Partial<Persona> = {};
  if (existsSync(file)) raw = JSON.parse(readFileSync(file, "utf8"));
  const name = String(raw.name ?? "Assistant");
  return {
    name,
    user: String(raw.user ?? "the user"),
    voice: String(raw.voice ?? "fig_warm_deadpan"),
    personality: raw.personality ?? `You are ${name}, a sharp, friendly assistant.`,
    catchphrase: String(raw.catchphrase ?? `${name} here.`),
    codeDirs: (Array.isArray(raw.codeDirs) && raw.codeDirs.length ? raw.codeDirs : ["~"]).map(String).map(expand),
    workNotes: String(raw.workNotes ?? ""),
  };
}

export const PERSONA = loadPersona();

/** The personality text: inline, or read from Hermes so a Hermes user keeps one source of truth. */
export function personalityText(p: Persona = PERSONA): string {
  if (typeof p.personality === "string") return p.personality;
  const key = p.personality.hermes;
  const cfg = Bun.YAML.parse(readFileSync(join(HOME, ".hermes/config.yaml"), "utf8")) as any;
  const text = cfg?.agent?.personalities?.[key];
  if (!text) throw new Error(`personality "${key}" missing from ~/.hermes/config.yaml agent.personalities`);
  return String(text);
}
