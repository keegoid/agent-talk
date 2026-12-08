import { describe, expect, test } from "bun:test";
import { agentEnv, claudeArgs, claudeEvents, codexArgs, codexEvents, isBrain } from "./brains.ts";

describe("brain argv", () => {
  test("Claude Code never bypasses permissions and streams partial text", () => {
    const a = claudeArgs("what's my pwd", "speak plainly", "sess-1");
    expect(a).toContain("--include-partial-messages");
    expect(a.join(" ")).not.toMatch(/dangerously|bypassPermissions|--permission-mode/);
    expect(a.slice(a.indexOf("--resume"), a.indexOf("--resume") + 2)).toEqual(["--resume", "sess-1"]);
    expect(a[a.indexOf("-p") + 1]).toBe("what's my pwd");          // one argv item, never a shell string
  });

  test("Codex is sandboxed to workspace writes and never bypasses the sandbox", () => {
    const a = codexArgs("fix it");
    expect(a.slice(a.indexOf("-s"), a.indexOf("-s") + 2)).toEqual(["-s", "workspace-write"]);
    expect(a.join(" ")).not.toMatch(/dangerously|full-auto|danger-full-access/);
    expect(a.at(-1)).toBe("fix it");
    const r = codexArgs("and then?", "thread-9");
    expect(r.slice(0, 3)).toEqual(["codex", "exec", "resume"]);
    expect(r.slice(-2)).toEqual(["thread-9", "and then?"]);
  });

  test("agents run on subscriptions: API keys and the nested-session marker are stripped", () => {
    process.env.ANTHROPIC_API_KEY = "x"; process.env.OPENAI_API_KEY = "y"; process.env.CLAUDECODE = "1";
    const env = agentEnv();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
    delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY; delete process.env.CLAUDECODE;
  });

  test("only known brains are accepted from the phone", () => {
    expect(isBrain("codex")).toBe(true);
    expect(isBrain("rm -rf")).toBe(false);
    expect(isBrain("__proto__")).toBe(false);
    expect(isBrain(undefined)).toBe(false);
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
      `{"type":"result","subtype":"success","is_error":false,"result":"You are in /Users/k.","session_id":"s-42"}`,
    ];
    expect(lines.flatMap(l => claudeEvents(l, on))).toEqual([
      { type: "delta", text: "Checking. " },
      { type: "tool", tool: "Bash", preview: "pwd" },
      { type: "done", text: "You are in /Users/k.", failed: false },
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
