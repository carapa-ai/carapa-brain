#!/bin/sh
# ── CarapaBrain — Build & CVE Scan ───────────────────────────────────────
# Run manually to rebuild the image and scan for vulnerabilities.
#
# Usage:
#   ./build.sh            — build using cache
#   ./build.sh --no-cache — full rebuild, no Docker cache (picks up OS patches)
set -e

STACK_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$STACK_DIR"

IMAGE="carapa-brain:latest"
BUILD_ARGS=""
SCAN=1

for arg in "$@"; do
    case "$arg" in
        --no-cache)
            BUILD_ARGS="$BUILD_ARGS --no-cache"
            echo "Full rebuild (no Docker cache)..."
            ;;
        --no-scan)
            SCAN=0
            ;;
        *)
            echo "Unknown option: $arg" >&2
            exit 1
            ;;
    esac
done

echo "══════════════════════════════════════════════════════════"
echo "  CarapaBrain — Build & CVE Scan"
echo "══════════════════════════════════════════════════════════"

# ── Build the image ──────────────────────────────────────────────────────
echo ""
echo "Building CarapaBrain image..."
# The image extends the public CarapaBot runtime; its harnesses come from the
# CarapaBot stack's separately installed volume (see stack/README.md).
BOT_IMAGE="${CARAPA_BOT_IMAGE:-carapa-bot:0.2.0}"
if ! docker image inspect "$BOT_IMAGE" >/dev/null 2>&1; then
    echo "Base image $BOT_IMAGE not found. Build it with stacks/carapa-bot/build.sh in the CarapaBox repository (or pull it), then retry." >&2
    exit 1
fi
# BUILD_ARGS contains only fixed flags parsed above.
# shellcheck disable=SC2086
docker build $BUILD_ARGS \
    --build-arg BRAIN_RUNTIME_BASE="$BOT_IMAGE" \
    --build-arg GIT_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)" \
    -t "$IMAGE" .

# ── CVE scan ─────────────────────────────────────────────────────────────
if [ "$SCAN" -eq 1 ]; then
    echo ""
    echo "Scanning $IMAGE for vulnerabilities..."
    if command -v trivy >/dev/null 2>&1; then
        trivy image --severity HIGH,CRITICAL --exit-code 1 "$IMAGE"
    elif docker scout version >/dev/null 2>&1; then
        docker scout cves "local://$IMAGE" --only-severity critical,high
    else
        echo "No CVE scanner found. Install trivy or docker scout."
        echo "  Manual scan: trivy image --severity HIGH,CRITICAL $IMAGE"
    fi
fi

echo ""
echo "Done."
