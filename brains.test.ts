import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BRAINS, agentEnv, claudeArgs, claudeEvents, codexArgs, codexEvents, hermesEvents, isBrain } from "./brains.ts";
import { codeDirsProblem } from "./config.ts";

describe("brain argv", () => {
  test("Claude Code: prompt never in argv, permission mode pinned to default, no bypass", () => {
    const a = claudeArgs("speak plainly", "sess-1");
    expect(a).toContain("--include-partial-messages");
    expect(a.slice(a.indexOf("--permission-mode"), a.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "default"]);
    expect(a.join(" ")).not.toMatch(/dangerously|bypassPermissions/);
    expect(a.slice(a.indexOf("--resume"), a.indexOf("--resume") + 2)).toEqual(["--resume", "sess-1"]);
    expect(a[a.indexOf("-p") + 1]).toBe("--output-format");           // -p takes no prompt here: stdin carries it
  });

  test("Codex: prompt on stdin, sandbox and approvals pinned on first turn and on resume", () => {
    for (const a of [codexArgs(), codexArgs("thread-9")]) {
      expect(a.at(-1)).toBe("-");
      expect(a).toContain('sandbox_mode="workspace-write"');
      expect(a).toContain('approval_policy="never"');
      expect(a).toContain("sandbox_workspace_write.network_access=false");
      expect(a.join(" ")).not.toMatch(/dangerously|full-auto|danger-full-access/);
    }
    expect(codexArgs("thread-9").slice(0, 3)).toEqual(["codex", "exec", "resume"]);
    expect(codexArgs("thread-9").at(-2)).toBe("thread-9");
  });

  test("agents see an allowlisted environment: no tokens, keys, or nested-session marker", () => {
    Object.assign(process.env, { ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "y", GITHUB_TOKEN: "z", AWS_SECRET_ACCESS_KEY: "w", CLAUDECODE: "1" });
    const env = agentEnv();
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "CLAUDECODE"]) expect(env[k]).toBeUndefined();
    expect(env.PATH).toBe(process.env.PATH!);
    expect(env.LIFEOS_NOTIFICATION_CHANNEL).toBe("agent-talk"); // harness voice hooks stay silent
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "CLAUDECODE"]) delete process.env[k];
  });

  test("only known brains are accepted from the phone", () => {
    expect(isBrain("codex")).toBe(true);
    for (const bad of ["rm -rf", "__proto__", "constructor", undefined]) expect(isBrain(bad)).toBe(false);
  });
});

describe("code folders an agent may write", () => {
  const state = mkdtempSync(join(tmpdir(), "agent-talk-state-"));
  const code = mkdtempSync(join(tmpdir(), "agent-talk-code-"));
  test("home, its ancestors, and folders holding the private state are refused", () => {
    expect(codeDirsProblem([], state)).toMatch(/set codeDirs/);
    expect(codeDirsProblem([homedir()], state)).toMatch(/whole home/);
    expect(codeDirsProblem(["/"], state)).toMatch(/whole home/);
    expect(codeDirsProblem([tmpdir()], state)).toMatch(/private state/);
    expect(codeDirsProblem([join(code, "missing")], state)).toMatch(/does not exist/);
    expect(codeDirsProblem([code], state)).toBeNull();
  });
});

describe("stream parsing", () => {
  test("Claude Code stream-json: session, text deltas, tool use, result", () => {
    const ids: string[] = [];
    const on = (id: string) => ids.push(id);
    const lines = [
      `{"type":"system","subtype":"init","session_id":"s-42","tools":[]}`,
      `{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Checking. "}}}`,
      `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"pwd"}}]}}`,
      `not json`,
      `{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{"}}}`,
      `{"type":"result","subtype":"success","is_error":false,"result":"You are in /Users/sam.","session_id":"s-42"}`,
    ];
    expect(lines.flatMap(l => claudeEvents(l, on))).toEqual([
      { type: "delta", text: "Checking. " },
      { type: "tool", tool: "Bash", preview: "pwd" },
      { type: "done", text: "You are in /Users/sam.", failed: false },
    ]);
    expect(ids).toEqual(["s-42", "s-42"]);
  });

  test("Codex exec --json (recorded 2026-12-07): thread, command, whole messages, turn end", () => {
    const ids: string[] = [];
    const lines = [
      `{"type":"thread.started","thread_id":"01a253a8-05cd-7941-a9ed-d57dd89e1608"}`,
      `{"type":"turn.started"}`,
      `{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Assistant on Codex here."}}`,
      `{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc pwd","aggregated_output":"","exit_code":null,"status":"in_progress"}}`,
      `{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc pwd","aggregated_output":"/Users/sam/code\\n","exit_code":0,"status":"completed"}}`,
      `{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"🗣️ Assistant: I’m in \`/Users/sam/code\`."}}`,
      `{"type":"turn.completed","usage":{"input_tokens":57319}}`,
    ];
    const evs = lines.flatMap(l => codexEvents(l, id => ids.push(id)));
    expect(ids).toEqual(["01a253a8-05cd-7941-a9ed-d57dd89e1608"]);
    expect(evs.map(e => e.type)).toEqual(["delta", "tool", "delta", "done"]);
    expect(evs[1]).toEqual({ type: "tool", tool: "shell", preview: "/bin/bash -lc pwd" });
  });
});

describe("brain adapters", () => {
  test("every brain has the same shape, so callers never branch on its name", () => {
    for (const b of Object.values(BRAINS)) {
      expect(typeof b.label).toBe("string");
      expect(typeof b.offline).toBe("boolean");
      expect(typeof b.missing).toBe("function");
      expect(typeof b.run).toBe("function");
    }
    // The phone page gets only the labels: JSON drops the functions.
    expect(JSON.parse(JSON.stringify(BRAINS)).hermes).toEqual({ label: BRAINS.hermes.label, offline: true });
  });

  test("Hermes run events map to brain events, and an approval answers allow-once or deny for its own prompt", async () => {
    const asked: unknown[] = [];
    const answer = (id: string, gen: number) => async (choice: string) => { asked.push([id, gen, choice]); return true; };
    expect(hermesEvents({ event: "message.delta", delta: "Hi. " }, answer)).toEqual([{ type: "delta", text: "Hi. " }]);
    expect(hermesEvents({ event: "tool.started", tool: "terminal", preview: "ls" }, answer)).toEqual([{ type: "tool", tool: "terminal", preview: "ls" }]);
    const [ap] = hermesEvents({ event: "approval.request", command: "rm x", description: "delete", prompt_id: "p1", execution_generation: 3 }, answer);
    expect(ap).toMatchObject({ type: "approval", command: "rm x", description: "delete" });
    if (ap?.type !== "approval") throw new Error("no approval");
    expect(await ap.answer("deny")).toBe(true);
    expect(asked).toEqual([["p1", 3, "deny"]]);
    expect(hermesEvents({ event: "approval.settled" }, answer)).toEqual([{ type: "approval.settled" }]);
    expect(hermesEvents({ event: "run.completed", output: "Done." }, answer)).toEqual([{ type: "done", text: "Done." }]);
    expect(hermesEvents({ event: "run.cancelled" }, answer)).toEqual([{ type: "done", text: "", stopped: true }]);
    expect(hermesEvents({ event: "something.new" }, answer)).toEqual([]);
  });
});
