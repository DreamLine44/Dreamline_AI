#!/usr/bin/env bash
set -euo pipefail

base_url="${VOICE_HEALTH_URL:-http://127.0.0.1:8765/v1/realtime/capabilities}"
if [[ -n "${LIVE_VOICE_SERVICE_TOKEN:-}" ]]; then
  curl --fail --silent --show-error \
    --header "Authorization: Bearer ${LIVE_VOICE_SERVICE_TOKEN}" \
    "${base_url}"
else
  curl --fail --silent --show-error "${base_url}"
fi
printf '\n'
