---
description: Start the usage-timeline live dashboard and open it in the browser
---

1. Run `bash ${CLAUDE_PLUGIN_ROOT}/scripts/start.sh` and note the URL. Pass `--no-open` through if the user asked for it.

2. The server samples the limit percentages on its own (about 20 seconds after start, then every `auto_sample_minutes`), so nothing more is needed. If a usage tool is available in this session (`get_usage` or equivalent), post one sample now so the dashboard has numbers straight away:
   - Call it, write its JSON result to a temp file, and post it with the per-install token:
     `curl -sS --data-binary @<file> -H 'content-type: application/json' -H "x-timeline-token: $(cat ~/.cache/usage-timeline/token)" http://localhost:<port>/ingest`
   - If no such tool is available, skip this step without comment.

3. Report the URL, and the 5h / weekly percentages if you captured them.
