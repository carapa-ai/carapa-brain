#!/bin/bash
# ── CarapaBrain pre-start hook ────────────────────────────────────────────
# Runs before `docker compose up` for each instance. Brain uses the sibling
# carapa-bot stack's harness volume, so validate that selection, then check
# that the Brain image exists. Nothing is downloaded or installed here.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
bun "$SCRIPT_DIR/../carapa-bot/check-harness.mjs" "$SCRIPT_DIR/../carapa-bot"

IMAGE="${CARAPA_BRAIN_IMAGE:-carapa-brain:latest}"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    echo "[carapa-brain] Image $IMAGE not found. Build it with build.sh in the carapa-brain repository." >&2
    exit 1
fi
