#!/usr/bin/env bun
/**
 * One command for agent-talk. A profile is a folder holding a persona.json (and, through its "home" field, where
 * that persona's state lives). A deployment can keep its persona in its own repo, separate from private runtime
 * state, without needing environment variables.
 *
 *   agent-talk [--profile <dir>] talk [args]            talk at the Mac (same arguments as talk.ts)
 *   agent-talk [--profile <dir>] phone [args]           talk from your phone (same arguments as phone.ts)
 *   agent-talk [--profile <dir>] setup [args]           check and install every piece (same arguments as setup.ts)
 *   agent-talk [--profile <dir>] persona                pick name, voice and personality, with spoken previews
 *   agent-talk [--profile <dir>] persona <personality>  switch personality only: a preset, or hermes:<key>
 *
 * Without --profile the persona is ~/.agent-talk/persona.json, as before. `bun link` in this folder puts
 * `agent-talk` on your PATH.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { sharesDefaultState, stateDirFor } from "./state.ts";   // pure: loads no persona

/** The shipped presets, read from personalities/ so the help never drifts from what ships. */
const PRESET_NAMES = readdirSync(join(import.meta.dir, "personalities")).filter(f => f.endsWith(".md")).map(f => f.slice(0, -3)).sort();

const USAGE = `usage: agent-talk [--profile <dir>] <talk|phone|setup|persona> [args]
  talk                  talk at the Mac          (--brain hermes|claude|codex, --selftest, --mic-check)
  phone                 talk from your phone     (--tailnet [name] from anywhere on your tailnet, --link)
  setup                 check and install every piece
  persona               pick name, voice and personality
  persona <personality> switch personality only: ${PRESET_NAMES.join(", ")}, or hermes:<name>`;

const SCRIPTS: Record<string, string> = { talk: "talk.ts", phone: "phone.ts", setup: "setup.ts", persona: "setup.ts" };

/** The command line as a plan: which script, with which arguments and environment. Exported for tests. */
export function plan(argv: string[], env: Record<string, string | undefined> = process.env):
  { script: string; args: string[]; env: Record<string, string | undefined> } | { error: string } {
  // --help anywhere is help, never the start of an interactive run, and never taken as a flag's value.
  if (argv.includes("--help") || argv.includes("-h")) return { error: USAGE };
  const rest = [...argv];
  let profile: string | undefined;
  const at = rest.indexOf("--profile");
  if (at >= 0) {
    profile = rest[at + 1];
    if (!profile || profile.startsWith("--")) return { error: "--profile needs a folder" };
    rest.splice(at, 2);
  }
  const cmd = rest.shift();
  if (!cmd || cmd === "help") return { error: USAGE };
  const script = Object.hasOwn(SCRIPTS, cmd) ? SCRIPTS[cmd] : undefined;   // never an inherited name like toString
  if (!script) return { error: `unknown command "${cmd}"\n${USAGE}` };
  let args = rest;
  if (cmd === "persona") {
    const pick = rest[0] && !rest[0].startsWith("--") ? rest[0] : undefined;
    args = pick ? ["--persona-only", "--personality", pick, "--yes", ...rest.slice(1)] : ["--persona-only", ...rest];
  }
  const out = { ...env };
  if (profile !== undefined) {
    const dir = resolve(profile);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return { error: `profile folder not found: ${dir}` };
    const file = join(dir, "persona.json");
    // A profile must name its own state folder, or it would quietly share the default install's phone token and CA.
    const need = `a profile needs ${file} with its own state folder, e.g. { "home": "~/.${dir.split("/").pop()}-talk" }`;
    let raw: any;
    try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { return { error: need }; }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: need };
    // The exact folder this launch would use ($AGENT_TALK_HOME included), checked once, by the resolver config uses.
    const state = stateDirFor(file, raw, env);
    if (sharesDefaultState(state)) return { error: `${need}; it would use ${state}, the default install's state` };
    out.AGENT_TALK_PERSONA = file;
    out.AGENT_TALK_HOME = state;   // the child uses the folder checked here, whatever the file says by the time it starts
  }
  return { script, args, env: out };
}

if (import.meta.main) {
  const p = plan(process.argv.slice(2));
  if ("error" in p) { console.error(p.error); process.exit(p.error === USAGE ? 0 : 1); }
  const child = Bun.spawn(["bun", join(import.meta.dir, p.script), ...p.args], { env: p.env, stdio: ["inherit", "inherit", "inherit"] });
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => child.kill(sig));   // the child cleans up, then we exit
  process.exit(await child.exited);
}
