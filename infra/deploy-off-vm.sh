#!/usr/bin/env bash
set -euo pipefail

# Build the production image locally and deploy it to the OCI Micro VPS via SSH
# without running heavy Docker/Bun builds inside the 1 GB RAM instance.
#
# Usage:
#   VPS_HOST=ubuntu@seu-servidor.exemplo SSH_OPTS="-i ~/.ssh/oci.key" ./infra/deploy-off-vm.sh

VPS_HOST="${VPS_HOST:?VPS_HOST is required (e.g. ubuntu@seu-servidor.exemplo)}"
VPS_APP_DIR="${VPS_APP_DIR:-/opt/backend-pfm}"
IMAGE_NAME="${IMAGE_NAME:-backend-pfm:prod}"
TARGET_PLATFORM="${TARGET_PLATFORM:-linux/amd64}"
SSH_OPTS="${SSH_OPTS:-}"

SSH_KEEPALIVE_OPTS=(-o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ConnectTimeout=15)

# shellcheck disable=SC2086
SSH_CMD=(ssh "${SSH_KEEPALIVE_OPTS[@]}" ${SSH_OPTS} "${VPS_HOST}")

LOCAL_TAR="$(mktemp /tmp/pfm-image.XXXXXX.tar.gz)"
REMOTE_TAR="/tmp/pfm-image-$$.tar.gz"

cleanup() {
    rm -f "${LOCAL_TAR}"
}
trap cleanup EXIT

echo "==> [1/4] Building ${IMAGE_NAME} (${TARGET_PLATFORM}) locally..."
docker build --platform "${TARGET_PLATFORM}" --target production -t "${IMAGE_NAME}" .

echo "==> [2/4] Saving and compressing image locally..."
docker save "${IMAGE_NAME}" | gzip -1 > "${LOCAL_TAR}"

echo "==> [3/4] Uploading compressed image to ${VPS_HOST} via scp..."
# shellcheck disable=SC2086
scp "${SSH_KEEPALIVE_OPTS[@]}" ${SSH_OPTS} "${LOCAL_TAR}" "${VPS_HOST}:${REMOTE_TAR}"

echo "==> [4/4] Loading image and restarting remote production stack without rebuilding..."
"${SSH_CMD[@]}" "trap 'rm -f \"${REMOTE_TAR}\"' EXIT && gunzip -c '${REMOTE_TAR}' | docker load && rm -f '${REMOTE_TAR}' && cd '${VPS_APP_DIR}' && BACKEND_IMAGE='${IMAGE_NAME}' docker compose -f compose.yaml -f compose.production.yaml up -d --no-build && docker image prune -f"

echo "Deploy finished successfully."
