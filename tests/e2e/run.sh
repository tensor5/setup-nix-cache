#!/usr/bin/env bash
# Run the E2E workflow with nektos/act against a local RustFS S3 server.
# The stack is defined in process-compose.yaml; this wrapper only picks
# the container runtime and provides a throwaway data directory and signing
# key, so no AWS account or secrets are needed.
#
# Requires the dev shell (act, process-compose, rustfs), nix, and docker or
# podman.
#
# Usage: tests/e2e/run.sh [installer...]
# Without arguments every installer of the workflow matrix runs (in
# parallel); e.g. `tests/e2e/run.sh determinate` runs only that entry.
set -euo pipefail

cd "$(dirname "$0")/../.."

if ! command -v docker >/dev/null 2>&1; then
  export DOCKER_HOST="${DOCKER_HOST:-unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock}"
fi

E2E_DATA_DIR="$(mktemp -d)"
export E2E_DATA_DIR
trap 'rm -rf "$E2E_DATA_DIR"' EXIT

# Throwaway signing key, passed to act as the NIX_CACHE_SECRET_KEY secret
# (the one the README stores in GitHub secrets). It only lives in this
# process tree's environment.
NIX_CACHE_SECRET_KEY="$(nix --extra-experimental-features nix-command \
  key generate-secret --key-name e2e-cache)"
export NIX_CACHE_SECRET_KEY

# act flags that restrict the job matrix, read by process-compose.yaml.
E2E_ACT_MATRIX=""
for installer in "$@"; do
  E2E_ACT_MATRIX+=" --matrix installer:$installer"
done
export E2E_ACT_MATRIX

process-compose up --tui=false --no-server \
  --config tests/e2e/process-compose.yaml
