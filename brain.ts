/**
 * The brain: the live system prompt, the pacing note, and one streamed reply from the local OpenAI-compatible server.
 * No side effects on import (no temp dirs, no signal handlers), so setup can use the exact path talk uses and still
 * be interrupted at a blocking prompt: a JS SIGINT handler never runs while prompt() holds the thread.
 */
import { readLines } from "./brains.ts";
import { PERSONA, personalityText, type Persona } from "./config.ts";

export const BRAIN = process.env.AGENT_TALK_BRAIN ?? "http://127.0.0.1:8000";

/**
 * The model a server is running, from its /v1/models: the entry marked loaded when the server marks them (mlx-vlm
 * lists every cached model), else the first. Null when it lists none.
 */
export async function servedModel(base: string): Promise<string | null> {
  const { data = [] } = await (await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(5000) })).json() as { data?: { id: string; loaded?: boolean }[] };
  const marked = data.some(m => "loaded" in m);
  return (marked ? data.find(m => m.loaded === true) : data[0])?.id ?? null;
}

/** The live system prompt for a persona; setup's personality preview uses the same one, so it hears what talk will say. */
export const systemFor = (p: Persona = PERSONA): string => `${personalityText(p)}

You are talking out loud with ${p.user}, face to face. This is a spoken conversation:
- Default: one short sentence, two at most, for answers, opinions, advice, reassurance and banter; this overrides any length guidance above. Lead with the answer; no filler. The only exception: when ${p.user} asks for a story, a scene, a walkthrough, or more detail, take the room it needs, make it vivid, and stop when it is done. Even then, keep it to about a minute spoken unless asked for longer.
- Plain speech only: no markdown, lists, emoji, code, or stage directions.
- Your voice is picked separately and can sound like anyone, so never call yourself a guy, girl, man, woman, or any other gendered word.
- No identity line and no closer line here; just talk.`;

/**
 * Rides on the newest turn of each Talk request (never stored in the history). The same words in the system prompt
 * did nothing against a personality that brings things up unprompted: replaying one phone chat 3 times, 6 to 8 of 21
 * replies still ended fishing for a topic. Next to the turn, 0 of 21 did.
 * Length (2026-12-11, 3 samples x 11 prompts per wording): a bare "two sentences at most" also capped the stories and
 * scenes a user asked for (median 24-31 words). "Let the moment set the length" fixed that but let opinions, advice and
 * reassurance run long (9/21 over two sentences, one 7 s wait for first audio), because a personality that allows a few
 * sentences then wins. Short by default, overriding the personality, with named exceptions and a one-minute bound: 0/21
 * ordinary replies over two sentences, asked-for room about 110 words. Naming "explain how" or putting the minute in
 * the trigger list made ordinary advice run long again (8/21).
 */
const PACING = `[Reply to what ${PERSONA.user} just said in one short sentence, two at most, unless he asked for a story, a scene, a walkthrough, or more detail; then take the room it needs, about a minute spoken at most unless he asks for longer, and end there. Do not ask, tell, or nudge him to say or do anything next (no "tell me...", no "let's get going", no "what's next") unless he invites it or you genuinely want to know something. Never fish for a topic, a task, or what is really on his mind.]`;

export async function brainModel(): Promise<string> {
  const id = await servedModel(BRAIN);
  if (!id) throw new Error(`the brain at ${BRAIN} lists no model`);
  return id;
}

/** Text deltas from an OpenAI-style SSE stream; bad lines skipped. */
export async function* deltas(body: NonNullable<Response["body"]>): AsyncGenerator<string> {
  for await (const line of readLines(body.pipeThrough(new TextDecoderStream()).getReader())) {
    if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
    try {
      const d = JSON.parse(line.slice(6)).choices?.[0]?.delta?.content;
      if (d) yield String(d);
    } catch { /* a malformed event is skipped, never fatal */ }
  }
}

export type Turn = { role: "user" | "assistant"; content: string };

/** One streamed reply from the local Qwen, given the last 20 turns; the pacing note rides on the newest one. */
export async function qwenStream(model: string, system: string, history: Turn[], signal?: AbortSignal): Promise<AsyncGenerator<string>> {
  const recent = history.slice(-20);
  const last = recent.at(-1);
  const turns = last?.role === "user" ? [...recent.slice(0, -1), { role: "user", content: `${last.content}\n\n${PACING}` }] : recent;
  const r = await fetch(`${BRAIN}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model, stream: true, temperature: 0.8, max_tokens: 900,   // room for a story or scene; ordinary replies stop long before
      messages: [{ role: "system", content: system }, ...turns],
    }),
    signal,
  });
  if (!r.ok || !r.body) throw new Error(`brain ${r.status}`);
  return deltas(r.body);
}
