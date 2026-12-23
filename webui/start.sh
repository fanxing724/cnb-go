#!/usr/bin/env bash
# Start the cnb-go WebUI preview server inside the CNB workspace.
# Requires the platform-injected CNB_TOKEN and CNB_REPO_SLUG.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_DIR="${WEBUI_RUN_DIR:-/workspace/.webui}"
PORT="${WEBUI_PORT:-8080}"
PID_FILE="$RUN_DIR/webui.pid"
LOG_FILE="$RUN_DIR/webui.log"

mkdir -p "$RUN_DIR"

if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$OLD_PID" 2>/dev/null || break
      sleep 0.2
    done
    kill -9 "$OLD_PID" 2>/dev/null || true
  fi
fi
pkill -f "$DIR/server.mjs" 2>/dev/null || true

if [ -z "${CNB_TOKEN:-}" ]; then
  echo "[webui] CNB_TOKEN is missing; refusing to start." >&2
  exit 1
fi
if [ -z "${CNB_REPO_SLUG:-}" ]; then
  echo "[webui] CNB_REPO_SLUG is missing; refusing to start." >&2
  exit 1
fi

cd "$DIR"
nohup node "$DIR/server.mjs" >"$LOG_FILE" 2>&1 &
echo $! >"$PID_FILE"

for _ in $(seq 1 30); do
  if curl -sf --max-time 1 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    echo "[webui] healthy at http://127.0.0.1:${PORT}"
    PREVIEW="${CNB_VSCODE_PROXY_URI:-}"
    if [ -n "$PREVIEW" ]; then
      echo "[webui] preview: ${PREVIEW//\{\{port\}\}/${PORT}}"
    fi
    exit 0
  fi
  sleep 0.3
done

echo "[webui] failed to start; last log lines:" >&2
tail -n 30 "$LOG_FILE" >&2 || true
exit 1
