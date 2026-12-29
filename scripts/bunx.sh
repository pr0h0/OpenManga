#!/usr/bin/env bash
# Run a bun command inside a disposable container (keeps the host clean).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# No network unless asked: joining the compose network by default put every lint and typecheck on a running
# production stack's internal network. Set OM_NETWORK=openmanga_internal for commands that need its postgres/redis.
NET_ARGS=()
if [ -n "${OM_NETWORK:-}" ]; then NET_ARGS=(--network "$OM_NETWORK"); fi
# Docker creates the volume owned by root, which the user below could not write to.
if ! docker volume inspect openmanga-bun-cache >/dev/null 2>&1; then
  docker run --rm --network none --entrypoint chown -v openmanga-bun-cache:/cache oven/bun:1.5-debian \
    "$(id -u):$(id -g)" /cache
fi
exec docker run --rm -i -u "$(id -u):$(id -g)" -e HOME=/tmp -e BUN_INSTALL_CACHE_DIR=/cache \
  -v openmanga-bun-cache:/cache -v "$ROOT":/repo -w /repo "${NET_ARGS[@]}" \
  ${OM_ENV_FILE:+--env-file "$OM_ENV_FILE"} ${OM_DOCKER_ARGS:-} oven/bun:1.5-debian "$@"
