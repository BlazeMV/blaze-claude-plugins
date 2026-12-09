---
description: Start the claude-timeline live dashboard, take a quota snapshot, and open it in the browser
---

1. Run `bash ${CLAUDE_PLUGIN_ROOT}/scripts/start.sh` and note the URL. Pass `--no-open` through if the user asked for it.

2. Take a quota snapshot, so the dashboard can show the official 5-hour, weekly and per-model percentages next to the token counts:
   - If a usage tool is available in this session (`get_usage` or equivalent), call it, write its JSON result to a temp file, and post it with the per-install token:
     `curl -sS --data-binary @<file> -H 'content-type: application/json' -H "x-timeline-token: $(cat ~/.cache/claude-timeline/token)" http://localhost:<port>/ingest`
   - If no such tool is available, skip this step without comment. The dashboard still renders token history and says the quota row is unsampled.

3. Report the URL, and the 5h / weekly percentages if you captured them.

The snapshot is point-in-time. Re-run this command whenever you want the percentages refreshed; the dashboard labels how old the sample is.
