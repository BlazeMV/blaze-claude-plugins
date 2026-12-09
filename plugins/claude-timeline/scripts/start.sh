#!/bin/bash
# Start the claude-timeline server in the background and open it in the browser.
set -e
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CACHE="${CLAUDE_TIMELINE_CACHE_DIR:-$HOME/.cache/claude-timeline}"
PID_FILE="$CACHE/server.pid"
LOG="$CACHE/server.log"
PORT=$(node -e "import('$DIR/config.mjs').then(m => console.log(m.readConfig().port))" 2>/dev/null || echo 7373)
URL="http://localhost:$PORT"

serving() { curl -fsS --max-time 2 "$URL/data" >/dev/null 2>&1; }

open_url() {
  [ "$1" = "--no-open" ] && return 0
  if command -v open >/dev/null; then open "$URL"
  elif command -v xdg-open >/dev/null; then xdg-open "$URL"
  fi
}

if serving; then
  if [ -f "$PID_FILE" ]; then echo "already running (pid $(cat "$PID_FILE")) on $URL"
  else echo "already running on $URL (pid file missing — stop with: pkill -f claude-timeline/scripts/server.mjs)"
  fi
  open_url "$1"
  exit 0
fi

mkdir -p "$CACHE"
nohup node "$DIR/server.mjs" > "$LOG" 2>&1 &
NEW=$!
echo $NEW > "$PID_FILE"

for _ in $(seq 1 40); do
  serving && break
  kill -0 "$NEW" 2>/dev/null || break
  sleep 0.25
done

if serving; then
  echo "started pid $NEW on $URL"
  open_url "$1"
else
  rm -f "$PID_FILE"
  echo "failed to start — last lines of $LOG:"
  tail -5 "$LOG"
  exit 1
fi
