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
import { HOME, PERSONA, codeDirsProblem } from "./config.ts";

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

const CLAUDE_MODEL = process.env.AGENT_TALK_CLAUDE_MODEL ?? "opus";
const CODEX_MODEL = process.env.AGENT_TALK_CODEX_MODEL ?? "gpt-6.1-sol";
const CODEX_EFFORT = process.env.AGENT_TALK_CODEX_EFFORT ?? "medium";          // voice wants an answer in seconds, not minutes
/** Agents start in the first code folder; Codex may write only inside the code folders. */
const AGENT_CWD = PERSONA.codeDirs[0] ?? HOME;   // unused unless codeDirsProblem() is null
const CODEX_WRITE_DIRS = PERSONA.codeDirs.slice(1);
const TURN_LIMIT_MS = Number(process.env.AGENT_TALK_TURN_LIMIT_MS ?? 10 * 60_000);

/** Per phone session: the agent's own conversation id, so follow-ups continue the same thread. */
const threads = new Map<string, string>();
const MAX_THREADS = 16;
function remember(key: string, id: string) {
  if (!threads.has(key) && threads.size >= MAX_THREADS) threads.delete(threads.keys().next().value!);
  threads.set(key, id);
}

/**
 * Only what the CLIs need to run and find their own login. Everything else (tokens, cloud keys, API keys that
 * would switch billing to pay-per-token) stays out of reach of a prompt-injected tool call.
 */
const ENV_ALLOW = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR", "TERM", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];
export function agentEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && (ENV_ALLOW.includes(k) || k.startsWith("LC_"))) env[k] = v;
  // agent-talk is the only voice in the room: this tells a harness whose hooks speak (LifeOS reads it) that this
  // session is not a desktop terminal, so its own spoken cues stay silent instead of talking over the reply.
  env.LIFEOS_NOTIFICATION_CHANNEL = "agent-talk";
  return env;
}

/**
 * The argv for one Claude Code turn. The prompt goes on stdin, never argv, so words can never become flags.
 * Permission mode is pinned to default whatever the user's settings say: a tool Claude Code would ask about
 * is refused (nobody is at the Mac to answer), and a settings-level bypass mode does not apply.
 */
export function claudeArgs(instructions: string, resume?: string): string[] {
  return [
    "claude", "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--permission-mode", "default", "--model", CLAUDE_MODEL, "--append-system-prompt", instructions,
    ...(resume ? ["--resume", resume] : []),
  ];
}

/**
 * The argv for one Codex turn. The prompt goes on stdin ("-"), never argv. Sandbox and approvals are set on
 * every call, resume included, so the user's config.toml can never widen them: writes only inside the code
 * folders, no network for commands, never waits for an approval nobody can give.
 */
export function codexArgs(resume?: string): string[] {
  const roots = JSON.stringify(PERSONA.codeDirs);
  const common = ["--json", "--skip-git-repo-check", "-m", CODEX_MODEL, "-c", `model_reasoning_effort="${CODEX_EFFORT}"`,
    "-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"',
    "-c", "sandbox_workspace_write.network_access=false", "-c", `sandbox_workspace_write.writable_roots=${roots}`];
  if (resume) return ["codex", "exec", "resume", ...common, resume, "-"];
  return ["codex", "exec", ...common, "-s", "workspace-write", "-C", AGENT_CWD,
    ...CODEX_WRITE_DIRS.flatMap(d => ["--add-dir", d]), "-"];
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

/** Complete lines from a text stream; a line split across chunks is joined, an unterminated last line dropped. */
export async function* readLines(reader: { read(): Promise<{ done: boolean; value?: string }> }): AsyncGenerator<string> {
  let buf = "";
  for (let c = await reader.read(); !c.done; c = await reader.read()) {
    buf += c.value ?? "";
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    yield* lines;
  }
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
  const argv = brain === "claude" ? claudeArgs(instructions, resume) : codexArgs(resume);
  // Codex exec has no system-prompt flag; the spoken-turn rules ride in front of every prompt.
  const input = brain === "claude" ? prompt : `${instructions}\n\n${PERSONA.user} said: ${prompt}`;
  const p = Bun.spawn(argv, { cwd: AGENT_CWD, env: agentEnv(), stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
  // stderr is drained as it comes (a full pipe would stall the agent); only the tail is kept for the log.
  let errTail = "";
  const errDone = (async () => { for await (const c of p.stderr.pipeThrough(new TextDecoderStream())) errTail = (errTail + c).slice(-2000); })().catch(() => {});
  const reader = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
  // Stop: SIGTERM, then SIGKILL if it lingers; the reader is cancelled so a tool still holding stdout cannot stall the turn.
  let hard: ReturnType<typeof setTimeout> | undefined;
  const kill = () => {
    try { p.kill("SIGTERM"); } catch { /* gone */ }
    hard ??= setTimeout(() => { try { p.kill("SIGKILL"); } catch { /* gone */ } }, 3000);
    reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", kill, { once: true });
  const limit = setTimeout(kill, TURN_LIMIT_MS);
  const parse = brain === "claude" ? claudeEvents : codexEvents;
  let finished = false;
  try {
    try {
      for await (const line of readLines(reader)) for (const ev of parse(line, id => remember(key, id))) {
        if (ev.type === "done") finished = true;
        yield ev;
      }
    } catch { /* a read that fails after kill() is the end of the stream */ }
    const code = await Promise.race([p.exited, Bun.sleep(5000).then(() => "still running")]);
    await Promise.race([errDone, Bun.sleep(200)]);
    if (!finished) {
      if (!signal.aborted) console.error(`${brain} exited ${code}: ${errTail.trim().slice(-400)}`);
      yield { type: "done", text: signal.aborted ? "Stopped." : "", failed: !signal.aborted };
    }
  } finally {
    clearTimeout(limit);
    signal.removeEventListener("abort", kill);
    if (p.exitCode === null) kill();
    else if (hard) clearTimeout(hard);
  }
}

/** Is this brain installed here? A missing CLI is named, never a silent failure. */
export function brainMissing(brain: BrainId): string | null {
  if (brain === "hermes") return null;
  if (!Bun.which(brain)) return `${brain} is not installed (not on PATH)`;
  return codeDirsProblem();
}
