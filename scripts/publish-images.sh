#!/usr/bin/env bash
# Tag and optionally push a locally built CarapaBrain image to a registry
# namespace as <ns>/carapa-brain:<version> (Debian) or <version>-alpine. Builds nothing, never logs in,
# never writes inside the repository and never changes the local source image.
#
# Usage: scripts/publish-images.sh --namespace <ns> [--variant debian|alpine] [--image <local-ref>] [--push] [--latest] [--force]
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/publish-images.sh --namespace <ns> [--variant debian|alpine] [--image <local-ref>] [--push] [--latest] [--force]

Without --push it is a dry run: it checks the local image and prints the
target reference, the image's version, commit and architecture, and tags or
pushes nothing.

  --namespace <ns>    Registry namespace, required ([a-z0-9][a-z0-9_-]*)
  --variant <v>       debian (default, tag <version>) or alpine (tag <version>-alpine);
                      must match the distribution of the image's CarapaBot base
  --image <ref>       Local image to publish (default: carapa-brain:latest)
  --push              Tag and push
  --latest            Also push :latest (debian) or :alpine (alpine)
  --force             Push even when the versioned tag already exists in the registry
EOF
}

NAMESPACE="" VARIANT="debian" IMAGE="carapa-brain:latest" PUSH=0 LATEST=0 FORCE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --namespace) [[ $# -ge 2 ]] || { usage >&2; exit 2; }; NAMESPACE="$2"; shift 2 ;;
    --namespace=*) NAMESPACE="${1#--namespace=}"; shift ;;
    --variant) [[ $# -ge 2 ]] || { usage >&2; exit 2; }; VARIANT="$2"; shift 2 ;;
    --variant=*) VARIANT="${1#--variant=}"; shift ;;
    --image) [[ $# -ge 2 ]] || { usage >&2; exit 2; }; IMAGE="$2"; shift 2 ;;
    --image=*) IMAGE="${1#--image=}"; shift ;;
    --push) PUSH=1; shift ;;
    --latest) LATEST=1; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Error: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ ! "$NAMESPACE" =~ ^[abcdefghijklmnopqrstuvwxyz0123456789][abcdefghijklmnopqrstuvwxyz0123456789_-]*$ ]]; then
  echo "Error: --namespace is required and must match [a-z0-9][a-z0-9_-]*" >&2
  exit 2
fi

case "$VARIANT" in
  debian) SUFFIX="" LATEST_TAG="latest" ;;
  alpine) SUFFIX="-alpine" LATEST_TAG="alpine" ;;
  *) echo "Error: --variant must be debian or alpine" >&2; exit 2 ;;
esac

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version_of() { sed -nE 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' | head -n 1; }
VERSION="$(version_of < "$REPO_ROOT/package.json")"
if [[ ! "$VERSION" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]]; then
  echo "Error: invalid version '$VERSION' in package.json" >&2
  exit 1
fi

docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "Error: local image $IMAGE not found; run ./build.sh" >&2; exit 1; }

# An image built from other code carries another package.json version.
image_version="$(docker run --rm --entrypoint cat "$IMAGE" /app/package.json | version_of)"
if [[ "$image_version" != "$VERSION" ]]; then
  echo "Error: $IMAGE contains version '$image_version', package.json says '$VERSION'; rebuild it" >&2
  exit 1
fi
# The CarapaBot base records its distribution (debian-13, alpine-3.23); a Debian
# image must not be pushed under the -alpine tag or the other way round.
distro="$(docker image inspect --format '{{index .Config.Labels "com.docker.dhi.distro"}}' "$IMAGE")"
if [[ "$distro" != "$VARIANT"-* ]]; then
  echo "Error: $IMAGE is based on '${distro:-unknown}', not $VARIANT; pass the matching --variant" >&2
  exit 1
fi
commit="$(docker run --rm --entrypoint cat "$IMAGE" /app/VERSION 2>/dev/null || echo unknown)"
arch="$(docker image inspect --format '{{.Architecture}}' "$IMAGE")"

TARGET="$NAMESPACE/carapa-brain:$VERSION$SUFFIX"
printf '%-34s %-40s %-10s %-10s %-12s %s\n' "LOCAL IMAGE" "TARGET REFERENCE" "VERSION" "COMMIT" "BASE" "ARCH"
printf '%-34s %-40s %-10s %-10s %-12s %s\n' "$IMAGE" "$TARGET" "$image_version" "$commit" "$distro" "$arch"

if [[ "$PUSH" -eq 0 ]]; then
  echo
  echo "Dry run (pass --push to tag and push)"
  exit 0
fi

if [[ "$FORCE" -eq 0 ]] && docker manifest inspect "$TARGET" >/dev/null 2>&1; then
  echo "Error: $TARGET already exists in the registry (use --force to overwrite)" >&2
  exit 1
fi

refs=("$TARGET")
[[ "$LATEST" -eq 1 ]] && refs+=("$NAMESPACE/carapa-brain:$LATEST_TAG")
for ref in "${refs[@]}"; do
  docker tag "$IMAGE" "$ref"
  docker push "$ref"
done

echo
echo "Pushed images:"
for ref in "${refs[@]}"; do
  digest="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$ref" | grep -m1 "^${ref%:*}@" | sed 's/.*@//')"
  printf '  %-40s %s\n' "$ref" "$digest"
done
