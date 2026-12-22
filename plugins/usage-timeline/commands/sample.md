---
description: Re-anchor the usage-timeline quota percentages — calls the usage tool once and posts the result to the running server. No server start, no browser.
---

Take one quota sample and post it. Do not start the server and do not open a browser.

1. Call the session's usage tool (`get_usage` or equivalent). If no such tool is available, say so in one line and stop — a headless `claude -p` session does not have it.

2. Write its JSON result to a temp file and post it:

   `curl -sS --data-binary @<file> -H 'content-type: application/json' -H "x-timeline-token: $(cat ~/.cache/usage-timeline/token)" http://localhost:<port>/ingest`

   Default port is `7373`; read `~/.claude/usage-timeline.json` if the user changed it. A connection error means the server is not running — say so and suggest `/usage-timeline:timeline`, do not start it yourself.

3. Report the percentages in one line, e.g. `5h 38% · weekly 49% · Fable 58%`.

The server already samples on its own every `auto_sample_minutes`. This command is for a fresh reading right now, and it is the only source of usage credits.
