#!/usr/bin/env bash
set -euo pipefail

PROJECT="sousakuten-top-preview"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
COMPOSE_FILE="${REPO_DIR}/docker-compose.preview.yml"

remote_url=$(git -C "$REPO_DIR" remote get-url origin)
slug=${remote_url#*github.com[:/]}
slug=${slug%.git}
slug=$(printf '%s' "$slug" | tr '[:upper:]' '[:lower:]')
# Monorepo: each app publishes its own image under <repo>/<app>/preview.
APP="$(basename "$REPO_DIR")"
MONOREPO_ROOT="$(cd "$REPO_DIR/../.." && pwd)"
slug="${slug}/${APP}"

export IMAGE_SLUG="$slug"

if [ "$#" -ge 1 ]; then
  # A tag was given: pull the published preview image (e.g. pr-123, sha-abc, latest).
  TAG="$1"
  IMAGE="ghcr.io/${slug}/preview:${TAG}"
  echo "Pulling ${IMAGE}"
  docker pull "$IMAGE"
else
  # No tag: build the image from the current working tree (local preview).
  TAG="local"
  IMAGE="ghcr.io/${slug}/preview:${TAG}"
  echo "Building ${IMAGE} from ${MONOREPO_ROOT} (APP=${APP})"
  docker build --build-arg APP="$APP" -t "$IMAGE" "$MONOREPO_ROOT"
fi

export TAG

cleanup() {
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" down --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

echo "Starting preview on http://localhost:3000 (Ctrl-C to stop)"
docker compose -p "$PROJECT" -f "$COMPOSE_FILE" up --remove-orphans
