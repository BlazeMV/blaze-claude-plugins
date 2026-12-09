#!/bin/bash
CACHE="${CLAUDE_TIMELINE_CACHE_DIR:-$HOME/.cache/claude-timeline}"
PID_FILE="$CACHE/server.pid"
PATTERN="claude-timeline/scripts/server.mjs"

if [ -f "$PID_FILE" ]; then
  PID=$(cat "$PID_FILE")
  rm -f "$PID_FILE"
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID" && echo "stopped pid $PID"
    exit 0
  fi
  echo "stale pid file removed"
fi

if pgrep -f "$PATTERN" >/dev/null 2>&1; then
  pkill -f "$PATTERN" && echo "stopped orphaned server"
else
  echo "not running"
fi
