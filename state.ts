/**
 * Where a run keeps its state (phone CA and certificates, token, cues, logs), decided in one place. Pure: importing
 * this reads no persona, so the CLI can check a profile even when the default persona file is broken.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const HOME = homedir();
const DEFAULT_HOME = join(HOME, ".agent-talk");
const expand = (p: string) => (p === "~" ? HOME : p.startsWith("~/") ? join(HOME, p.slice(2)) : p);

/**
 * $AGENT_TALK_HOME, else the persona's "home" (relative to the persona file, never to where you launched), else
 * ~/.agent-talk. config.ts and the CLI both use this, so the folder the CLI approves is the folder a launch uses.
 */
export function stateDirFor(personaFile: string | null, raw: Record<string, unknown>, env: Record<string, string | undefined> = process.env): string {
  // Taken exactly as given (an empty value means unset): the CLI passes a checked absolute path, and trimming it could
  // turn "/x/state " into a different folder.
  const fromEnv = env.AGENT_TALK_HOME;
  if (fromEnv && fromEnv.trim()) return resolve(expand(fromEnv));
  const h = typeof raw.home === "string" ? raw.home.trim() : "";
  return h && personaFile ? resolve(dirname(resolve(personaFile)), expand(h)) : DEFAULT_HOME;
}

/** A persona file's JSON object, or {} when it is missing, unreadable or not an object. */
export function readPersonaFile(file: string): Record<string, unknown> {
  try {
    const raw = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

/**
 * Whether a state folder belongs to the default install: ~/.agent-talk, wherever the default persona's own "home"
 * moved it, or home itself. Compared on real paths, so an alias or another spelling counts.
 */
export function sharesDefaultState(dir: string): boolean {
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const defaultFile = join(DEFAULT_HOME, "persona.json");
  const moved = stateDirFor(defaultFile, readPersonaFile(defaultFile), {});
  return [DEFAULT_HOME, moved, HOME].map(real).includes(real(dir));
}
