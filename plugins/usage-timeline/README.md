# usage-timeline

Live web dashboard of your Claude Code usage against your plan limits: the current 5-hour window prompt by prompt, the week with a projection to its reset, and a 30-day trend by model and project. Built from Claude Code's own transcripts and its free `/usage` command, so it works in the terminal and in the Claude desktop app, with no statusLine and no changes to your settings.

## What it shows

- **Current 5h window**: percent of the 5-hour limit with the ceiling drawn in, a projection to where your current rate crosses it, and prompt markers sized by the share of the limit each one ate. With no window open the header says `idle` and the chart shows the last five hours in tokens.
- **Current week**: every weekly limit (all models, and model-scoped ones such as Fable) as a sampled line, with a shaded range out to the reset that runs from your 7-day average pace to your last-24h pace.
- **Limit chips**: the sampled percent and its age, the live estimate, time to reset, time until full, and how much of the reading did not come from Claude Code on this machine ("off-dashboard").
- **Prompts table**: this window, today, this week, or any day you click in the daily chart. Each row has calls, tokens and its share of the 5-hour and weekly limits. Hover for the split into input / cache write (5m vs 1h) / cache read / output / thinking, tokens per model, and web search and fetch counts.
- **Subagent tokens** folded into the prompt that spawned them, with the agent share called out separately.
- **Daily tokens** for 30 days, stacked by model, project or token type.
- **What's driving usage**: the breakdown `/usage` reports for the last 24h and 7d, with the biggest contributors and the top skills, subagents, plugins and MCP servers.
- **Alerts** (off by default): desktop notifications when a limit crosses a level, will run out early, or resets.
- **Problems** the server hit in the last hour, such as a failed sample, shown in the header.

Tokens only, no dollar estimates: rates differ per model and per cache TTL, and a stale price table is worse than none.

## Requirements

- Claude Code with plugin support (tested on v2.1.341)
- Node.js 18+
- macOS or Linux (`~/.cache`, `~/.claude` paths; works on WSL)
- For automatic limit samples: the `claude` CLI at `~/.local/bin/claude`, `/opt/homebrew/bin/claude`, `/usr/local/bin/claude` or on `PATH`, logged in
- For alerts: macOS, or Linux with `notify-send`

## Install

```
/plugin marketplace add BlazeMV/blaze-claude-plugins
/plugin install usage-timeline@blaze-claude-plugins
```

Then:

```
/usage-timeline:timeline
```

Server starts, browser opens. The first run backfills 30 days of transcripts; the dashboard renders immediately and shows backfill progress while it works. The first limit sample lands about 20 seconds after start.

## Commands

| Command | What it does |
|---------|--------------|
| `/usage-timeline:timeline` | Start the server (default port `7373`) and open the dashboard |
| `/usage-timeline:sample` | Post a limit sample from the desktop app's usage tool right now, without waiting for the next automatic one |
| `/usage-timeline:timeline-stop` | Stop the server |
| `/usage-timeline:timeline-autostart enable` | launchd (macOS) or systemd-user (Linux) unit: start at login, restart on crash |
| `/usage-timeline:timeline-autostart disable` | Remove the unit |
| `/usage-timeline:timeline-autostart status` | Show whether autostart is installed and active |

## Where the numbers come from

### Tokens

- Read from `~/.claude/projects/**/*.jsonl`, including `<session>/subagents/agent-*.jsonl`. Each assistant message's `usage` block is counted once, deduped by API message id.
- Attributed to the prompt that caused it by walking the transcript's parent-uuid chain. Subagent calls carry no link back to the parent turn, so they go to the prompt that was running in the parent session at that time.
- A prompt is anything that starts a turn: typed text from the terminal or the desktop app (with or without attachments, quotes or pasted content), a skill slash command, a `claude -p` call, a scheduled run, or the brief a session was started with. Built-in commands such as `/model`, tool results, interrupts and injected notifications are not prompts.
- Requests with no prompt behind them (title generation, classifiers) count in the daily totals and against the limits, and are reported as not tied to a prompt.

### Limit percentages

- The server samples them itself. Every `auto_sample_minutes` it runs `claude -p /usage --output-format json`, a local command with no model turn, so it costs nothing. It runs in `~/.cache/usage-timeline/sampler` and deletes the transcript it leaves.
- Extra samples are taken about 20 seconds after start and when a new 5-hour window opens.
- `/usage-timeline:sample` adds one from the desktop app's usage tool on demand. Only that source carries usage credits.
- The same `/usage` output carries the "What's driving usage" breakdown. The latest one is kept; it has no per-session split.

### The 5-hour window

- Aligned to the reset time in the latest sample, not a rolling five hours.
- A window opens on your first message after the previous one closed, on the minute of the hour your resets land on. After an idle gap the dashboard says `idle` until it sees usage, opens a window there, and samples once to confirm.

### Between samples

- Raw tokens do not map to a limit (cache reads are most of the volume but cost little), so usage is measured in weighted tokens: `in×1 + 5m-write×1.25 + 1h-write×2 + cache-read×0.1 + output×5`.
- Percent per weighted token is the newest sampled percent divided by the weighted tokens spent since that window opened. The live figure is the last sample plus that rate times what you have spent since, so every sample snaps it back to the reported value.
- Model-scoped weekly limits count only that model's tokens.
- Usage is kept in 10-minute slots. Slots and samples stay for at least 42 days so weekly windows can be compared; samples older than two days are thinned to one per 30 minutes.

### Per-prompt cost and off-dashboard usage

- Claude app chat and other machines spend the same limits and leave no transcript here, so a window's percent per token can only read high. The 20th percentile across past windows (at least four that reached 10%) is taken as what a weighted token really costs.
- A prompt's share of a limit is its weighted tokens times that cost. For a model-scoped limit, only the prompt's tokens on that model count.
- What is left of a sampled reading after the tracked tokens are priced is shown as off-dashboard.

### Projections

- 5-hour: the pace of the last 45 minutes, measured from the first call in them.
- Weekly: a range from the 7-day average pace to the last 24 hours' pace.

## Alerts

Set `alerts.enabled` to `true` in the config and restart the server. Each alert fires once per window and is remembered across restarts.

| Alert | Fires when |
|-------|------------|
| 5-hour level | The live estimate crosses a level in `five_hour_pct`. Only the highest level reached notifies. |
| Running out early | At or above `five_hour_early_from_pct`, the current pace fills the limit `five_hour_early_minutes` or more before the reset. |
| Weekly level | A sampled weekly reading crosses a level in `weekly_pct`. |
| Reset | A 5-hour window that reached `reset_after_pct` has reset. |

Sent with `osascript` on macOS and `notify-send` on Linux.

## Config

`~/.claude/usage-timeline.json`, created on first run. It is read at start, so restart the server after editing. Keys introduced by a new version are added to the file with their defaults.

| Key | Default | Meaning |
|-----|---------|---------|
| `port` | `7373` | Server port |
| `refresh_ms` | `2000` | Scan and push interval while a dashboard is open. With none open the server scans every 15 s. |
| `retention_days` | `30` | How much token and prompt history to keep and index |
| `auto_sample_minutes` | `15` | Minutes between automatic limit samples; `0` turns them off |
| `scan_bytes_per_pass` | `50331648` | Backfill throughput cap per tick, so the server stays responsive |
| `prompt_text_chars` | `200` | Prompt text kept per row |
| `alerts.enabled` | `false` | Desktop notifications for the limits below |
| `alerts.five_hour_pct` | `[80, 95]` | Levels for the 5-hour alert; `[]` turns it off |
| `alerts.five_hour_early_minutes` | `30` | Lead time for the running-out-early alert; `0` turns it off |
| `alerts.five_hour_early_from_pct` | `40` | Ignore the running-out-early alert below this level |
| `alerts.weekly_pct` | `[75, 90]` | Levels for the weekly alert; `[]` turns it off |
| `alerts.reset_after_pct` | `80` | Level a window must have reached for the reset alert; `0` turns it off |

Environment overrides: `PORT`, `USAGE_TIMELINE_CONFIG` (config file path), `USAGE_TIMELINE_CACHE_DIR` (state directory), `USAGE_TIMELINE_CLAUDE_BIN` (the `claude` binary the sampler runs).

State lives in `~/.cache/usage-timeline/`: `store.json` (rollups, 10-minute slots, prompts, limit samples, latest breakdown, alert state, file offsets), `seen.tsv` (dedupe ids), `token` (ingest secret), `server.pid`, `server.log`, and `sampler/` (the sampler's working directory). A new store version re-indexes the transcripts on its own and keeps the limit samples. Deleting the directory also forces a rebuild but loses the samples, which cannot be recovered.

## Endpoints

- `GET /` dashboard
- `GET /data` latest snapshot as JSON
- `GET /stream` Server-Sent Events, one message per change and at least one every 15 s
- `GET /prompts?from=<ms>&to=<ms>` prompts in a time range, heaviest first, up to 2000
- `POST /ingest` limit snapshot (`get_usage` output, or a `rate_limits` object)

Bound to `127.0.0.1`. Every request must arrive with a `localhost` / `127.0.0.1` Host header and, if it carries an Origin, the dashboard's own. That blocks DNS-rebinding attempts to read your prompt text from a web page. `/ingest` additionally requires `content-type: application/json` and an `x-timeline-token` header; the token is generated on first run in `~/.cache/usage-timeline/token` (mode 0600), so a page you happen to visit cannot post fake usage numbers into your dashboard.

## Limits

- The percentages are account-wide and include Claude app chat and other machines; the token history only covers Claude Code on this machine. The difference shows as off-dashboard and the two will not reconcile exactly.
- Percentages arrive as whole numbers, so readings under about 10% are coarse.
- If the sampler cannot run (no `claude` binary found, or not logged in), a window boundary after an idle gap is inferred from first use and can be wrong until the next sample. The header shows the sampler's error.
- The weekly off-dashboard figure needs four past weekly windows, so about five weeks of history.
- The `/usage` breakdown is Claude Code's own approximation: this machine only, and its shares overlap.
- Prompt history goes back `retention_days`.
- A session resumed or forked from another is deduped by message id, so shared history is not double counted.
