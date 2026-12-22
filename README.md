# agent-talk

Talk out loud with your AI agent on a Mac, fully offline if you want: hold space while you speak, let go, and it answers in its own voice about a second later. Use it at the Mac or from your phone on the same Wi-Fi.

```
you ── mic ──▶ ears (agent-voice Whisper) ──▶ brain ──▶ mouth (agent-voice, local) ──▶ speaker
                                              │
                         Talk:  local Qwen (fast, no tools, offline)
                         Work:  Hermes · local Qwen (offline)  ·  Claude Code · Opus  ·  Codex · GPT Sol
```

- **One steady voice.** The brain's reply streams in, and once it is complete it is spoken in a single voice call, so the voice and tone hold from the first word to the last. Measured on an M-series Mac with the local brain: first audio about 4 s after you stop talking for a two- or three-sentence reply (it was 1.6 s when the first sentence went out alone, in a noticeably different voice).
- **A voice with character.** The mouth is [agent-voice](https://github.com/keegoid/agent-voice) as installed by its `setup/setup.sh`. It designs the voice from its description on every call (Qwen3-TTS VoiceDesign), which keeps its range, emotion and quirks.
- **Pick the brain.** Talk mode is the direct local model. Work mode hands your words to a real agent with tools: Hermes on the local model, Claude Code, or Codex. Ears and mouth stay on your Mac whichever brain thinks; only the transcribed words go to a cloud brain, and only if you pick one.
- **Phone.** `bun phone.ts` serves a hold-to-talk page over HTTPS on your LAN, signed by a private CA that is name-constrained to private addresses, with a per-install token that never leaves the URL fragment.

## agent-voice and agent-talk

[agent-voice](https://github.com/keegoid/agent-voice) is a **voice**: a local text-to-speech server, and with its `setup/setup.sh` (formerly the separate agent-voice-setup repo) spoken cues for Claude Code. It talks *at* you. agent-talk is the **conversation** built on that voice:

| | agent-voice (with its setup) | agent-talk |
|---|---|---|
| Speaks text aloud in a designed voice | ✅ | ✅ uses agent-voice for it |
| Hears you (local speech-to-text) | ❌ | ✅ |
| Answers you, out loud, turn after turn | ❌ | ✅ hold space, talk, let go |
| Picks the brain: a local model, or an agent with tools (Hermes, Claude Code, Codex) | ❌ | ✅ |
| Personalities and a named agent | ❌ | ✅ four ready-made, or your own |
| Talk from your phone | ❌ | ✅ |

If you already installed agent-voice with agent-voice-setup, you have the voice; agent-talk's setup finds it and adds the rest.

## Quickstart

One command. Needs macOS on Apple Silicon; plan on **48 GB of memory or more** for the recommended local brain and about an hour the first time, mostly downloads (the brain alone is about 20 GB).

```bash
git clone https://github.com/keegoid/agent-talk && cd agent-talk && ./setup.sh
```

It checks each piece and, for anything missing, gives you options instead of guessing:

| Step | What it offers |
|---|---|
| Tools | Install `uv`, `sox`, `ffmpeg` with Homebrew (and Bun, if needed) |
| Mouth | Clone [agent-voice](https://github.com/keegoid/agent-voice) next to agent-talk and run its setup, with or without Claude Code voice cues |
| Ears | Check that agent-voice accepts in-memory Whisper turns. LFM3 setup is optional |
| Brain | Install vllm-mlx with Qwen3.6-35B and keep it running, run it only until you log out, or skip and use your own OpenAI-compatible server (`AGENT_TALK_BRAIN`) |
| Your agent | Name it, pick its voice and personality (it can play each one introducing itself) |
| Self-test | One spoken turn, with timings |

It is safe to re-run: it only touches what is missing. `./setup.sh --check` reports each piece, `./setup.sh --dry-run` shows what every option would run, and `bun setup.ts --persona-only` changes just your agent. Background servers log to `~/.agent-talk/logs/`.

Then talk: `bun talk.ts` at the Mac, or `bun phone.ts` for your phone. Or run `bun link` once and use the one command from anywhere: `agent-talk talk`, `agent-talk phone`, `agent-talk persona`.

<details>
<summary>Doing it by hand instead</summary>

1. **Mouth.** Install agent-voice with its [setup script](https://github.com/keegoid/agent-voice/tree/main/setup):

   ```bash
   git clone https://github.com/keegoid/agent-voice && cd agent-voice && ./setup/setup.sh
   ```

   Pick a voice when asked (Enter takes `fig_warm_deadpan`). The voice is designed on every call, which keeps its range and quirks.

2. **Ears.** The same agent-voice service handles Whisper. Install the conversation client:

   ```bash
   git clone https://github.com/keegoid/agent-talk && cd agent-talk && bun install
   ```

3. **Brain.** Any OpenAI-compatible server on `127.0.0.1:8000`; agent-talk uses the first model it lists. What we run, with thinking off so replies start fast:

   ```bash
   uv tool install vllm-mlx
   vllm-mlx serve mlx-community/Qwen3.6-35B-A3B-4bit --port 8000 \
     --enable-auto-tool-choice --tool-call-parser qwen --reasoning-parser qwen3 \
     --default-chat-template-kwargs '{"enable_thinking":false}' --stream-interval 1
   ```

   With less memory, serve a smaller Qwen. Keep it running with a LaunchAgent once you are happy with it.

4. **Persona.** Run `bun setup.ts --persona-only`: name your agent, pick a voice and a personality (it can play each one introducing itself), and it writes `~/.agent-talk/persona.json`. Without it you get the `blackmarket` personality under the name "Assistant".

5. **Check, then talk.**

   ```bash
   bun talk.ts --selftest       # one synthesized turn, no mic: proves ears, brain and mouth, prints timings
   bun talk.ts                  # hold space while you talk, let go to send; Ctrl-C to stop
   ```

</details>

### Choosing speech recognition

The Mac and phone clients default to Whisper large-v3 on agent-voice at
`http://127.0.0.1:8880`. Update agent-voice first. Setup checks the
`stt_turn_format` capability without loading Whisper. The first spoken turn
can download the model, so try `bun talk.ts --selftest` before going offline.
The client sends decoded English audio as 16 kHz mono PCM to
`/v1/audio/turns`. Whisper shares a worker with speech generation and may
wait for an active synthesis to finish.

For a separate LFM3 worker, set the same option for setup and each launch.

```bash
export AGENT_TALK_STT=lfm3
bun setup.ts
bun talk.ts  # or bun phone.ts
```

Setup then offers to download LFM3 and run it on port 8890. Existing
`AGENT_TALK_EARS` URLs keep using LFM3 unless you set
`AGENT_TALK_STT=whisper`. To restore defaults, unset both variables.
Changing `AGENT_TALK_MOUTH` alone never redirects recordings. Only point
`AGENT_TALK_EARS` at a trusted local service. A failed turn is never
retried through another provider.

Optional: [Work mode](#work-mode-a-brain-with-tools) and [the phone](#phone).

**Push to talk.** Nothing guesses when you are done: you hold space while you talk and let go to send, like the phone's button. Press space while the agent is talking to cut it off and talk instead. Holding needs a terminal that reports key releases (the kitty keyboard protocol: Ghostty, kitty, WezTerm, foot, recent iTerm2); anywhere else space toggles, press to talk and press again to send. The mic stays open while agent-talk runs, because opening it on a key press takes about half a second and clips your first word, but audio is kept only while you hold the key (plus 0.3 s before it) and is deleted after each turn.

## Your persona

Who is talking lives in `~/.agent-talk/persona.json` (fields in `config.ts`), so the code carries nothing personal. `agent-talk persona` (or `bun setup.ts --persona-only`) writes it for you, with a spoken preview of each personality; `agent-talk persona teacher` switches the personality alone. Startup prints a `persona:` line under `voice:` so you can see which one loaded.

Four personalities ship in `personalities/`. Name one in `"personality"`:

| Personality | What it is like |
|---|---|
| `blackmarket` (default) | Battered black-market tech, proud of its dents, swears for punch |
| `companion` | Dry, warm, opinionated, good company |
| `teacher` | Calm, patient teacher; clear explanations, no swearing (was `guide`, which still works) |
| `unfiltered` | Adults only: no filter, dark humor, explicit content when you want it. Needs `"adult": true` |

agent-talk already tells the brain the conversation is spoken, lets you set the pace, and speaks each reply in one steady voice, so a personality only has to say **who** it is. To write your own, put the text in `"personality"` instead of a name: temperament, how it talks, what it cares about, what it will not do. A few concrete sentences beat a list of adjectives:

```json
{
  "name": "Ada",
  "user": "Sam",
  "voice": "fig_warm_deadpan",
  "personality": "blackmarket",
  "catchphrase": "Ada here.",
  "codeDirs": ["~/code"],
  "workNotes": "Speech-to-text writes my project 'Quill' as 'quil', and 'agent talk' means this repo."
}
```

- `voice` names an agent-voice voice. At startup agent-talk checks it against the voices `http://127.0.0.1:8880/v1/health` lists.
- `personality` is a shipped personality's name, your own text, or `{ "hermes": "<key>" }` to read `agent.personalities.<key>` from `~/.hermes/config.yaml` (the picker lists these as `hermes:<key>`; a bare name such as `teacher` always means the preset, so a Hermes personality with the same name needs its `hermes:` prefix). A key that Hermes on this machine lacks falls back to `blackmarket` with a warning. Work mode with Hermes speaks as Hermes's own `display.personality`; startup notes it when that differs.
- `codeDirs` is where Work-mode agents start and the only place Codex may write. Leave it out if you only use Talk mode.
- `workNotes` is extra context for Work mode, for example names speech-to-text tends to mangle.
- `home` (optional) is this persona's state folder: phone certificate, token, cues, logs. Default `~/.agent-talk`.

### Profiles: a persona in a repo of its own

A profile is a folder with a `persona.json` in it. Give it a `"home"` outside the repo (state holds keys and a token, so never commit it), then run any command against it:

```bash
agent-talk --profile ~/my-agent talk --brain hermes
agent-talk --profile ~/my-agent phone
agent-talk --profile ~/my-agent persona        # or: persona teacher, persona hermes:noir
```

A deployment repo can ship a one-line launcher that calls `agent-talk --profile` on its own folder. The env vars still work: `AGENT_TALK_PERSONA` names the persona file, `AGENT_TALK_HOME` overrides its state folder.

## Work mode: a brain with tools

Talk mode is the local model and nothing else. Work mode hands your words to a real agent. Pick one with `--brain` at the Mac, or the 🧠 button on the phone:

| Brain | Runs | Setup |
|---|---|---|
| Hermes · local Qwen | Offline | [Hermes Agent](https://github.com/NousResearch/hermes-agent) with `model.provider: custom`, `model.base_url: http://127.0.0.1:8000/v1` and `model.default` set to the served model in `~/.hermes/config.yaml`. In `~/.hermes/.env` set `API_SERVER_ENABLED=true` and `API_SERVER_KEY=` a long random string, then keep `hermes gateway run` going (it serves `:8642`). `bun talk.ts --brain hermes` at the Mac, where tools that need approval are denied; on the phone its approvals arrive as Allow once / Deny. |
| Claude Code · Opus | Cloud, your Claude subscription | The `claude` CLI, signed in, and `codeDirs` set. `bun talk.ts --brain claude`. One Claude Code process stays open per conversation for follow-ups (closed after 10 idle minutes), and voice turns skip your MCP servers. |
| Codex · GPT Sol | Cloud, your ChatGPT subscription | The `codex` CLI, signed in, and `codeDirs` set. `bun talk.ts --brain codex` |

Ears and mouth stay on your Mac whichever brain thinks; only the transcribed words go to a cloud brain, and only if you pick one.

## Phone

`bun phone.ts` serves a hold-to-talk page on `https://<mac-ip>:8443`, same Wi-Fi only. The first time:

1. `bun phone.ts --setup`. It prints a talk link (scan the QR), a setup address on `:8080`, and the certificate's SHA-256 fingerprint.
2. On the phone, open the setup address and follow it: download the certificate and install it as a CA certificate. **Android** (tested): Settings → Security → Encryption & credentials → Install a certificate → CA certificate. **iPhone** (not yet tested): install the downloaded profile in Settings → General → VPN & Device Management, then turn it on under General → About → Certificate Trust Settings.
3. Compare the fingerprint the phone shows with the one the Mac printed. If they differ, delete the certificate and stop.
4. Open the talk link, the whole thing including the part after `#` (that is your token), and add it to your home screen.
5. Stop `--setup` with Ctrl-C and run plain `bun phone.ts` from then on.

The certificate authority is created on your Mac, stays in `~/.agent-talk`, and is name-constrained to private addresses, so it cannot vouch for any real website.

**Away from home (Tailscale).** To talk from anywhere on your tailnet (over 5G, say), give the phone server your Mac's MagicDNS name:

```bash
agent-talk phone --tailnet <mac>.<tailnet>.ts.net
```

Leave the name out and it is read from `tailscale status`. This points [Tailscale Serve](https://tailscale.com/kb/1312/serve) at port 8444 (tailnet only; it refuses to start if Funnel is on or Serve already serves something else there) and starts the server, which prints the talk link and QR. If the server already runs in the background, `agent-talk phone --tailnet --link` prints just the link and QR. The name must be this Mac's own (Serve only configures this Mac).

In this mode the server listens on `127.0.0.1` only, skips the local certificate (and refuses `--setup`), checks request origins against the Serve address, and still needs the token from the link. Setting `AGENT_TALK_TAILNET_ORIGIN=https://<mac>.<tailnet>.ts.net` instead of the flag also works, for launchd: it leaves Serve to you and keeps port 8443 unless `AGENT_TALK_PHONE_PORT` is set; that form must be a bare `https://…ts.net` origin and is refused at startup otherwise.

## Safety

- Work-mode cloud brains run on your subscriptions: API keys are removed from their environment.
- Claude Code runs with your own Claude Code allow rules but its permission mode pinned to `default`: a bypass mode in your settings does not apply, and anything it would ask about is refused (nobody is at the Mac to answer).
- Codex runs with `workspace-write`, approvals `never` and command network off, pinned on every turn including resumed ones, so your `config.toml` cannot widen them; it may write only inside `codeDirs`.
- Hermes approvals come to the phone as Allow once / Deny, never a standing grant. The stop button, or hanging up, stops any brain's run.
- Claude Code and Codex get the prompt on stdin (spoken words can never become command-line flags) and an allowlisted environment (no tokens or API keys). They are refused unless `codeDirs` names real folders that are not your home folder itself, an ancestor of it, or one holding `~/.agent-talk`.
- Phone setup: the one-time certificate download on `:8080` is plain HTTP, so always compare the SHA-256 fingerprint the Mac prints with the one the phone shows before trusting it, and stop `--setup` once the phone is done.
- Recordings and synthesized replies live in a temp folder that is deleted after each turn and on exit.

## Contributing

Use a topic branch and standard Git/GitHub commands, or your preferred
contributor tools. Fork the repository if you need push access and commit with
your configured identity. Open a pull request describing the change and the
checks you ran. Keep personal persona files, credentials, and runtime state
outside tracked source.

Install the locked dependencies with `bun install --frozen-lockfile`. These
checks use mocked services or temporary local servers and do not open the
microphone or speakers:

```bash
bun run typecheck
bun test config.test.ts brains.test.ts ears.test.ts ptt.test.ts phone.test.ts
bun cli.ts --help
```

Run `bun test` for the complete suite on macOS with SoX installed; it includes
audio playback checks.

## License

Apache-2.0.
