# agent-talk

Talk out loud with your AI agent on a Mac, fully offline if you want: speak, pause, and it answers in a steady voice about a second and a half later. Use it at the Mac or from your phone on the same Wi-Fi.

```
you ── mic ──▶ ears (LFM3-Omni-2B, local) ──▶ brain ──▶ mouth (agent-voice, local) ──▶ speaker
                                              │
                         Talk:  local Qwen (fast, no tools, offline)
                         Work:  Hermes · local Qwen (offline)  ·  Claude Code · Opus  ·  Codex · GPT Sol
```

- **Fast.** The reply streams, it is cut into sentences, and the first sentence is spoken while the rest is still being written. Measured on an M-series Mac: first audio about 1.6 s after you stop talking with the local brain.
- **One steady voice.** The mouth is [agent-voice](https://github.com/keegoid/agent-voice) as installed by agent-voice-setup, which clones one fixed reference recording per voice (Qwen3-TTS Base), so every sentence is the same person.
- **Pick the brain.** Talk mode is the direct local model. Work mode hands your words to a real agent with tools: Hermes on the local model, Claude Code, or Codex. Ears and mouth stay on your Mac whichever brain thinks; only the transcribed words go to a cloud brain, and only if you pick one.
- **Phone.** `bun phone.ts` serves a hold-to-talk page over HTTPS on your LAN, signed by a private CA that is name-constrained to private addresses, with a per-install token that never leaves the URL fragment.

## The pieces

| Piece | Repo | Role |
|---|---|---|
| Mouth | [keegoid/agent-voice](https://github.com/keegoid/agent-voice) | Local TTS server (Qwen3-TTS, MLX): designed and cloned voices on `:8880` |
| Mouth installer | [keegoid-nr/agent-voice-setup](https://github.com/keegoid-nr/agent-voice-setup) | One-command, checksum-pinned install of agent-voice, plus Claude Code voice cues |
| Conversation | this repo | Ears, brain routing, the talk loop, and the phone page |

## Requirements

- macOS on Apple Silicon, [Bun](https://bun.sh), [uv](https://docs.astral.sh/uv/), `sox` (`brew install sox`) and `ffmpeg`.
- agent-voice running on `127.0.0.1:8880` (run agent-voice-setup).
- A local OpenAI-compatible chat server on `127.0.0.1:8000` for Talk mode, for example `vllm-mlx` or `mlx_lm.server` with a Qwen model.
- The ears model, downloaded once: `huggingface-cli download LiquidAI/LFM3-Omni-2B-MLX-4bit`.
- Optional Work-mode brains: Hermes Agent with its API server on (`API_SERVER_KEY` in `~/.hermes/.env`), the `claude` CLI, the `codex` CLI.

## Run

```bash
bun install
./serve-ears.sh &            # first run creates .venv with mlx-vlm; offline after that
bun talk.ts --mic-check      # measures room noise and picks the start threshold
bun talk.ts                  # talk; Ctrl-C to stop
bun talk.ts --selftest       # one synthesized turn, no mic, prints timings
bun talk.ts --brain codex    # think with Codex (or claude) instead of the local model
bun phone.ts --setup         # phone: prints a QR link, serves the one-time CA download on :8080
```

## Your persona

Who is talking lives in `~/.agent-talk/persona.json` (see `config.ts`), so the code carries nothing personal:

```json
{
  "name": "Ada",
  "user": "Sam",
  "voice": "fig_warm_deadpan",
  "personality": "You are Ada: dry, warm, quick.",
  "catchphrase": "Ada here.",
  "codeDirs": ["~/code"],
  "workNotes": "Speech-to-text writes my project 'Quill' as 'quil'."
}
```

`personality` may instead be `{ "hermes": "<key>" }` to read `agent.personalities.<key>` from `~/.hermes/config.yaml`. To give the voice a fixed, steady sound, install it as a cloned voice with agent-voice-setup (`--voice-reference`), or let setup record one from the designed voice.

## Safety

- Work-mode cloud brains run on your subscriptions: API keys are removed from their environment.
- Claude Code runs with your own Claude Code allow rules but its permission mode pinned to `default`: a bypass mode in your settings does not apply, and anything it would ask about is refused (nobody is at the Mac to answer).
- Codex runs with `workspace-write`, approvals `never` and command network off, pinned on every turn including resumed ones, so your `config.toml` cannot widen them; it may write only inside `codeDirs`.
- Hermes approvals come to the phone as Allow once / Deny, never a standing grant. The stop button, or hanging up, stops any brain's run.
- Claude Code and Codex get the prompt on stdin (spoken words can never become command-line flags) and an allowlisted environment (no tokens or API keys). They are refused unless `codeDirs` names real folders that are not your home folder itself, an ancestor of it, or one holding `~/.agent-talk`.
- Phone setup: the one-time certificate download on `:8080` is plain HTTP, so always compare the SHA-256 fingerprint the Mac prints with the one the phone shows before trusting it, and stop `--setup` once the phone is done.
- Recordings and synthesized replies live in a temp folder that is deleted after each turn and on exit.

## License

Apache-2.0.
