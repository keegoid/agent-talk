#!/bin/bash
# Serve LFM3-Omni-2B as agent-talk's ears on 127.0.0.1:8890, fully offline.
# First run creates ./.venv with mlx-vlm; after that nothing needs the network.
set -euo pipefail
cd "$(dirname "$0")"
if curl -s -m 2 -o /dev/null http://127.0.0.1:8890/v1/models; then
  echo "Ears are already running on 127.0.0.1:8890 — nothing to start. Run: bun talk.ts"
  exit 0
fi
venv="${AGENT_TALK_EARS_VENV:-.venv}"
if [[ ! -x "$venv/bin/python" ]]; then
  uv venv -q --python 3.12 "$venv"
  uv pip install -q --python "$venv/bin/python" "mlx-vlm>=0.7.11"
fi
model=$(ls -d "$HOME"/.cache/huggingface/hub/models--LiquidAI--LFM3-Omni-2B-MLX-4bit/snapshots/*/ | head -1)
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
exec "$venv/bin/python" -m mlx_vlm.server --host 127.0.0.1 --port 8890 --model "$model"
