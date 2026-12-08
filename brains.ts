/**
 * Brains for Work mode: which agent harness does the thinking and the tool use.
 *
 *   hermes  Hermes Agent on the local Qwen (offline; tools with Allow once / Deny on the phone)   — phone.ts
 *   claude  Claude Code on Opus (cloud; your Claude subscription, your Claude Code permissions)   — this file
 *   codex   Codex CLI on GPT Sol (cloud; your ChatGPT subscription, Codex sandbox)                 — this file
 *
 * Ears and mouth stay local whichever brain is picked; only the transcribed words and the agent's own
 * tool traffic leave the Mac for a cloud brain. Talk mode never uses these: it is the direct local Qwen.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { PERSONA } from "./config.ts";

export type BrainId = "hermes" | "claude" | "codex";
export const BRAINS: Record<BrainId, { label: string; offline: boolean }> = {
  hermes: { label: "Hermes · Qwen (offline)", offline: true },
  claude: { label: "Claude Code · Opus", offline: false },
  codex: { label: "Codex · GPT Sol", offline: false },
};
export const isBrain = (s: unknown): s is BrainId => typeof s === "string" && Object.hasOwn(BRAINS, s);

export type BrainEvent =
  | { type: "delta"; text: string }
  | { type: "tool"; tool: string; preview: string }
  | { type: "done"; text: string; failed?: boolean };

const HOME = homedir();
const CLAUDE_MODEL = process.env.AGENT_TALK_CLAUDE_MODEL ?? "opus";
const CODEX_MODEL = process.env.AGENT_TALK_CODEX_MODEL ?? "gpt-6.1-sol";
const CODEX_EFFORT = process.env.AGENT_TALK_CODEX_EFFORT ?? "medium";          // voice wants an answer in seconds, not minutes
/** Agents start in the first code folder; Codex may write only inside the code folders. */
const AGENT_CWD = PERSONA.codeDirs[0] ?? HOME;
const CODEX_WRITE_DIRS = PERSONA.codeDirs.slice(1);
const TURN_LIMIT_MS = Number(process.env.AGENT_TALK_TURN_LIMIT_MS ?? 10 * 60_000);

/** Per phone session: the agent's own conversation id, so follow-ups continue the same thread. */
const threads = new Map<string, string>();
const MAX_THREADS = 16;
function remember(key: string, id: string) {
  if (!threads.has(key) && threads.size >= MAX_THREADS) threads.delete(threads.keys().next().value!);
  threads.set(key, id);
}
export const forgetThread = (brain: BrainId, session: string) => threads.delete(`${brain}:${session}`);

/** Subscription billing only: an API key in the environment would switch these CLIs to pay-per-token. */
export function agentEnv(): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]) delete env[k];
  return env;
}

/** The argv for one Claude Code turn. No permission bypass: a tool Claude Code would ask about is refused. */
export function claudeArgs(prompt: string, instructions: string, resume?: string): string[] {
  return [
    "claude", "-p", prompt, "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--model", CLAUDE_MODEL, "--append-system-prompt", instructions,
    ...(resume ? ["--resume", resume] : []),
  ];
}

/** The argv for one Codex turn: sandboxed writes to the code folders only, no network for commands, never asks. */
export function codexArgs(prompt: string, resume?: string): string[] {
  const common = ["--json", "--skip-git-repo-check", "-m", CODEX_MODEL, "-c", `model_reasoning_effort="${CODEX_EFFORT}"`];
  if (resume) {
    // `exec resume` keeps the original sandbox and folders; only the prompt is new.
    return ["codex", "exec", "resume", ...common, resume, prompt];
  }
  return ["codex", "exec", ...common, "-s", "workspace-write", "-C", AGENT_CWD,
    ...CODEX_WRITE_DIRS.flatMap(d => ["--add-dir", d]), prompt];
}

/** Claude Code stream-json lines → brain events. Exported for tests. */
export function claudeEvents(line: string, onSession: (id: string) => void): BrainEvent[] {
  let d: any; try { d = JSON.parse(line); } catch { return []; }
  if (d.session_id && (d.type === "system" || d.type === "result")) onSession(String(d.session_id));
  if (d.type === "stream_event") {
    const e = d.event;
    if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") return [{ type: "delta", text: String(e.delta.text ?? "") }];
    return [];
  }
  if (d.type === "assistant") {
    return (d.message?.content ?? []).filter((c: any) => c?.type === "tool_use")
      .map((c: any) => ({ type: "tool", tool: String(c.name), preview: preview(c.input) }) as BrainEvent);
  }
  if (d.type === "result") return [{ type: "done", text: String(d.result ?? ""), failed: !!d.is_error }];
  return [];
}

/** Codex exec --json lines → brain events. Exported for tests. */
export function codexEvents(line: string, onSession: (id: string) => void): BrainEvent[] {
  let d: any; try { d = JSON.parse(line); } catch { return []; }
  if (d.type === "thread.started" && d.thread_id) { onSession(String(d.thread_id)); return []; }
  const item = d.item;
  if (d.type === "item.started" && item?.type === "command_execution") return [{ type: "tool", tool: "shell", preview: String(item.command ?? "") }];
  if (d.type === "item.started" && item?.type && item.type !== "agent_message" && item.type !== "reasoning") return [{ type: "tool", tool: String(item.type), preview: "" }];
  // Codex sends each message whole; a paragraph break keeps two messages from running into one sentence.
  if (d.type === "item.completed" && item?.type === "agent_message") return [{ type: "delta", text: String(item.text ?? "") + "\n\n" }];
  if (d.type === "turn.completed") return [{ type: "done", text: "" }];
  if (d.type === "turn.failed" || d.type === "error") return [{ type: "done", text: "", failed: true }];
  return [];
}

function preview(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  return String(o.command ?? o.file_path ?? o.pattern ?? o.url ?? o.description ?? JSON.stringify(o)).slice(0, 160);
}

/**
 * Run one turn on Claude Code or Codex and stream its events. Aborting the signal kills the agent, so the
 * phone's stop button and a hang-up both end the run. `instructions` say how to talk for the ear.
 */
export async function* runAgent(brain: "claude" | "codex", prompt: string, session: string, instructions: string,
  signal: AbortSignal): AsyncGenerator<BrainEvent> {
  const key = `${brain}:${session}`, resume = threads.get(key);
  const argv = brain === "claude"
    ? claudeArgs(prompt, instructions, resume)
    // Codex exec has no system-prompt flag; the spoken-turn rules ride in front of every prompt.
    : codexArgs(`${instructions}\n\n${PERSONA.user} said: ${prompt}`, resume);
  const p = Bun.spawn(argv, { cwd: AGENT_CWD, env: agentEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const kill = () => { try { p.kill(); } catch { /* gone */ } };
  signal.addEventListener("abort", kill, { once: true });
  const limit = setTimeout(kill, TURN_LIMIT_MS);
  const parse = brain === "claude" ? claudeEvents : codexEvents;
  let finished = false;
  try {
    const reader = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (let c = await reader.read(); !c.done; c = await reader.read()) {
      buf += c.value;
      const lines = buf.split("\n"); buf = lines.pop() ?? "";
      for (const line of lines) for (const ev of parse(line, id => remember(key, id))) {
        if (ev.type === "done") finished = true;
        yield ev;
      }
    }
    const code = await p.exited;
    if (!finished) {
      const err = (await new Response(p.stderr).text()).trim().slice(-400);
      if (!signal.aborted) console.error(`${brain} exited ${code}: ${err}`);
      yield { type: "done", text: signal.aborted ? "Stopped." : "", failed: !signal.aborted };
    }
  } finally {
    clearTimeout(limit);
    signal.removeEventListener("abort", kill);
    kill();
  }
}

/** Is this brain installed here? A missing CLI is named, never a silent failure. */
export function brainMissing(brain: BrainId): string | null {
  if (brain === "hermes") return null;
  return Bun.which(brain) ? null : `${brain} is not installed (not on PATH)`;
}
