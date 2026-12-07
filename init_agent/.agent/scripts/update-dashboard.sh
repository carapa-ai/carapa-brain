#!/usr/bin/env bash
# Regenerate dashboard/index.html for an objective folder.
#
# Usage (from inside the objective folder):
#   bash /workspace/carapa-brain/.agent/scripts/update-dashboard.sh
#
# The script resolves the brain root from its own location so it works
# wherever the carapa-brain service is installed.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRAIN_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
OBJECTIVE_PATH="${1:-$(pwd)}"

exec bun "$BRAIN_DIR/src/gen-dashboard.ts" "$OBJECTIVE_PATH"
