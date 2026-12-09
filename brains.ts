/**
 * Brains for Work mode: which agent harness does the thinking and the tool use.
 *
 *   hermes  Hermes Agent on the local Qwen (offline; tools with Allow once / Deny on the phone)
 *   claude  Claude Code on Opus (cloud; your Claude subscription, your Claude Code permissions)
 *   codex   Codex CLI on GPT Sol (cloud; your ChatGPT subscription, Codex sandbox)
 *
 * Every brain is one adapter with the same shape: missing() says why it cannot run here, run() streams
 * BrainEvents and stops when its signal aborts. Callers never branch on which brain it is.
 *
 * Ears and mouth stay local whichever brain is picked; only the transcribed words and the agent's own
 * tool traffic leave the Mac for a cloud brain. Talk mode never uses these: it is the direct local Qwen.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME, PERSONA, codeDirsProblem } from "./config.ts";

export type BrainId = "hermes" | "claude" | "codex";
export type Approval = "once" | "deny";

/** done.text is the final reply when the brain reports one; stopped and failed runs leave it empty. */
export type BrainEvent =
  | { type: "delta"; text: string }
  | { type: "tool"; tool: string; preview: string }
  | { type: "approval"; command: string; description: string; answer: (choice: Approval) => Promise<boolean> }
  | { type: "approval.settled" }
  | { type: "done"; text: string; failed?: boolean; stopped?: boolean };

export type Brain = {
  label: string;
  offline: boolean;
  /** Why this brain cannot run here, or null when it can. */
  missing(): string | null;
  /** One turn. `instructions` say how to talk for the ear; aborting `signal` stops the run. */
  run(prompt: string, session: string, instructions: string, signal: AbortSignal): AsyncGenerator<BrainEvent>;
};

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
 * A brain that is a CLI run once per turn (Claude Code, Codex). Aborting the signal kills the process, so the
 * phone's stop button and a hang-up both end the run; the thread id it reports resumes the next turn.
 */
function cliAgent(o: {
  bin: string; label: string;
  argv(instructions: string, resume?: string): string[];
  input(instructions: string, prompt: string): string;
  parse(line: string, onSession: (id: string) => void): BrainEvent[];
}): Brain {
  return {
    label: o.label, offline: false,
    missing: () => Bun.which(o.bin) ? codeDirsProblem() : `${o.bin} is not installed (not on PATH)`,
    async *run(prompt, session, instructions, signal) {
      if (signal.aborted) { yield { type: "done", text: "", stopped: true }; return; } // stopped before it started
      const key = `${o.bin}:${session}`;
      const p = Bun.spawn(o.argv(instructions, threads.get(key)), {
        cwd: AGENT_CWD, env: agentEnv(), stdin: new Blob([o.input(instructions, prompt)]), stdout: "pipe", stderr: "pipe" });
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
      let finished = false;
      try {
        try {
          for await (const line of readLines(reader)) for (const ev of o.parse(line, id => remember(key, id))) {
            if (ev.type === "done") finished = true;
            yield ev;
          }
        } catch { /* a read that fails after kill() is the end of the stream */ }
        const code = await Promise.race([p.exited, Bun.sleep(5000).then(() => "still running")]);
        await Promise.race([errDone, Bun.sleep(200)]);
        if (!finished) {
          if (!signal.aborted) console.error(`${o.bin} exited ${code}: ${errTail.trim().slice(-400)}`);
          yield { type: "done", text: "", failed: !signal.aborted, stopped: signal.aborted };
        }
      } finally {
        clearTimeout(limit);
        signal.removeEventListener("abort", kill);
        if (p.exitCode === null) kill();
        else if (hard) clearTimeout(hard);
      }
    },
  };
}

// ---- Hermes: the same agent as the Hermes CLI (tools, files, skills, memory) via its loopback API server.
export const HERMES = process.env.AGENT_TALK_HERMES_URL ?? "http://127.0.0.1:8642";
/** Hermes's API key, read from its own .env at startup and never logged. */
function hermesKey(): string | null {
  try { return readFileSync(join(HOME, ".hermes/.env"), "utf8").match(/^API_SERVER_KEY=(.+)$/m)?.[1]?.trim() ?? null; }
  catch { return null; }
}
const HERMES_KEY = hermesKey();
const STOP_TRIES = 10;
const hermesHeaders = () => ({ authorization: `Bearer ${HERMES_KEY}`, "content-type": "application/json" });

/** The gateway auto-exits when idle; wake it on demand. */
async function ensureHermes(): Promise<boolean> {
  const up = () => fetch(`${HERMES}/health`, { signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false);
  if (await up()) return true;
  await Bun.spawn(["hermes", "gateway", "ensure", "--json", "--timeout", "60"], { stdout: "ignore", stderr: "ignore" }).exited;
  return up();
}

/**
 * One Hermes run event → brain events. `answer` builds the reply to an approval request. Exported for tests.
 * Approvals are only ever allow-once or deny, never a standing grant.
 */
export function hermesEvents(d: any, answer: (promptId: string, generation: number) => (choice: Approval) => Promise<boolean>): BrainEvent[] {
  switch (d?.event) {
    case "message.delta": return [{ type: "delta", text: String(d.delta ?? "") }];
    case "tool.started": return [{ type: "tool", tool: String(d.tool), preview: String(d.preview ?? "") }];
    case "approval.request":
      return [{ type: "approval", command: String(d.command ?? "").slice(0, 400), description: String(d.description ?? ""),
        answer: answer(String(d.prompt_id), Number(d.execution_generation)) }];
    case "approval.settled": return [{ type: "approval.settled" }];
    case "run.completed": return [{ type: "done", text: String(d.output ?? "") }];
    case "run.cancelled": return [{ type: "done", text: "", stopped: true }];
    case "run.failed": case "run.error":
      console.error(`hermes: ${JSON.stringify(d).slice(0, 300)}`);
      return [{ type: "done", text: "", failed: true }];
    default: return [];
  }
}

const hermes: Brain = {
  label: "Hermes · Qwen (offline)", offline: true,
  missing: () => HERMES_KEY ? null : "Hermes is not set up: add API_SERVER_KEY to ~/.hermes/.env",
  async *run(prompt, session, instructions, signal) {
    const stoppedEarly: BrainEvent = { type: "done", text: "", stopped: true };
    if (signal.aborted) { yield stoppedEarly; return; }
    if (!(await ensureHermes())) throw new Error("Hermes gateway did not come up");
    if (signal.aborted) { yield stoppedEarly; return; }
    const r = await fetch(`${HERMES}/v1/runs`, { method: "POST", headers: hermesHeaders(),
      body: JSON.stringify({ input: prompt, session_id: `agent-talk-${session}`, instructions }) });
    if (!r.ok) throw new Error(`hermes runs ${r.status}: ${await r.text()}`);
    const { run_id } = await r.json() as { run_id: string };
    // Stop asks Hermes to cancel, retrying (each try capped at 3 s) until it accepts or reports the run over;
    // a dropped event stream does not end the retries, since the run may still be going. A stop pressed while
    // the run was being created is honored here, once there is a run to stop.
    let finished = false;
    const stop = async () => {
      for (let tries = 1; !finished && tries <= STOP_TRIES; tries++) {
        const ok = await fetch(`${HERMES}/v1/runs/${run_id}/stop`, { method: "POST", headers: hermesHeaders(),
          signal: AbortSignal.timeout(3000) }).then(r => r.ok, () => false);
        if (ok) return;
        console.error(`      hermes did not accept stop (try ${tries} of ${STOP_TRIES})`);
        await Bun.sleep(1000);
      }
      if (!finished) console.error(`      hermes run ${run_id} may still be running: stop it with the hermes CLI`);
    };
    const onAbort = () => void stop();
    if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
    const answer = (promptId: string, generation: number) => async (choice: Approval) => {
      const a = await fetch(`${HERMES}/v1/runs/${run_id}/approval`, { method: "POST", headers: hermesHeaders(),
        body: JSON.stringify({ request_id: promptId, execution_generation: generation, choice }) });
      return a.ok;
    };
    let reader: { read(): Promise<{ done: boolean; value?: string }>; cancel(): Promise<void> } | undefined;
    try {
      const ev = await fetch(`${HERMES}/v1/runs/${run_id}/events`, { headers: hermesHeaders() });
      if (!ev.ok || !ev.body) throw new Error(`hermes events ${ev.status}`);
      const r = ev.body.pipeThrough(new TextDecoderStream()).getReader();
      reader = r;
      for await (const line of readLines(r)) {
        if (!line.startsWith("data:")) continue;
        let d: unknown; try { d = JSON.parse(line.slice(5)); } catch { continue; }
        for (const e of hermesEvents(d, answer)) {
          if (e.type === "done") finished = true;
          yield e;
          if (finished) return;
        }
      }
      // The event stream ended without the run reporting its end: nobody can follow it now, so it is stopped too.
      if (!signal.aborted) void stop();
      yield { type: "done", text: "", failed: !signal.aborted, stopped: signal.aborted };
    } finally {
      signal.removeEventListener("abort", onAbort);
      reader?.cancel().catch(() => {});
    }
  },
};

export const BRAINS: Record<BrainId, Brain> = {
  hermes,
  claude: cliAgent({
    bin: "claude", label: "Claude Code · Opus", argv: claudeArgs, input: (_, prompt) => prompt, parse: claudeEvents }),
  codex: cliAgent({
    bin: "codex", label: "Codex · GPT Sol", argv: (_, resume) => codexArgs(resume),
    // Codex exec has no system-prompt flag; the spoken-turn rules ride in front of every prompt.
    input: (instructions, prompt) => `${instructions}\n\n${PERSONA.user} said: ${prompt}`, parse: codexEvents }),
};
export const isBrain = (s: unknown): s is BrainId => typeof s === "string" && Object.hasOwn(BRAINS, s);
