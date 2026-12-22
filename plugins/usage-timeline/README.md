# usage-timeline

Live web dashboard of your Claude Code token usage: the current 5-hour window prompt by prompt, plus a 30-day trend by model and project. Built from Claude Code's own transcripts, so it works in the terminal and in the Claude desktop app, with no statusLine and no changes to your settings.

## What it shows

- **Current 5h window**: percent of the 5-hour limit with the ceiling drawn in, a projection to where your current rate crosses it, and prompt markers sized by the share of the limit each one ate
- **Per-prompt detail**: input / cache write (5m vs 1h) / cache read / output / thinking, plus web search and fetch counts, per model
- **Subagent tokens** folded into the prompt that spawned them, with the agent share called out separately
- **Daily tokens** for 30 days, stacked by model or grouped by project
- **Official quota percentages** (5-hour, weekly all-models, per-model weekly, usage credits) when a snapshot has been taken, labelled with the sample's age

Tokens only, no dollar estimates: rates differ per model and per cache TTL, and a stale price table is worse than none.

## Requirements

- Claude Code with plugin support (tested on v2.1.341)
- Node.js 18+
- macOS or Linux (`~/.cache`, `~/.claude` paths; works on WSL)

## Install

```
/plugin marketplace add BlazeMV/blaze-claude-plugins
/plugin install usage-timeline@blaze-claude-plugins
```

Then:

```
/usage-timeline:timeline
```

Server starts, browser opens. The first run backfills 30 days of transcripts; the dashboard renders immediately and shows backfill progress while it works.

## Commands

| Command | What it does |
|---------|--------------|
| `/usage-timeline:timeline` | Start the server (default port `7373`), take a quota snapshot if a usage tool is available, open the dashboard |
| `/usage-timeline:sample` | Re-anchor the quota percentages only — no server start, no browser |
| `/usage-timeline:timeline-stop` | Stop the server |
| `/usage-timeline:timeline-autostart enable` | launchd (macOS) or systemd-user (Linux) unit: start at login, restart on crash |
| `/usage-timeline:timeline-autostart disable` | Remove the unit |
| `/usage-timeline:timeline-autostart status` | Show whether autostart is installed and active |

## Where the numbers come from

**Tokens** are read from `~/.claude/projects/**/*.jsonl`, including `<session>/subagents/agent-*.jsonl`. Every assistant message's `usage` block is counted once, deduped by API message id, and attributed to the prompt that caused it by walking the transcript's parent-uuid chain. Subagent calls carry no link back to the parent turn, so they are attributed by timestamp within the parent session. Background requests with no originating prompt (title generation, classifiers) are counted in the daily totals and reported separately as unattributed.

**Quota percentages** cannot be polled: Claude Code exposes no usage subcommand, hook payloads carry no rate limits, and OpenTelemetry exports tokens and cost but no limit percentages. So `/usage-timeline:timeline` asks the session for them once and posts them to the server, and `/usage-timeline:sample` does only that part. Neither can be automated from cron: the usage tool is injected by the Claude desktop app, so a headless `claude -p` session does not have it. Inside a live desktop session `/loop 30m /usage-timeline:sample` works. The dashboard shows how old that sample is and hides the row when there is none. When a sample is fresh, the 5h window is aligned to Anthropic's actual reset time rather than a rolling five hours; once it expires the boundary rolls forward in 5-hour blocks.

**Limit percentages between samples are estimated.** Raw tokens do not map to a limit (cache reads are ~99% of volume but cost little), so percent per weighted token is calibrated from samples, where a weighted token is `in×1 + 5m-write×1.25 + 1h-write×2 + cache-read×0.1 + output×5`. Two samples inside one window give the slope directly as `Δpct ÷ Δweighted`, which cancels both whatever the window already held and whatever usage never reached a prompt. Reported percentages are whole numbers, so pairs are weighted by the size of their delta and only trusted once the deltas total 5 points; below that the cruder `pct ÷ tokens-since-window-start` is used, which runs steep. The live figure anchors on the last reported percentage and extrapolates only what you have spent since, so taking a fresh sample snaps it back to truth. Any constant bias in the basis, such as background requests that belong to no prompt, is absorbed by the calibration. Weekly limits use the same method over daily buckets, filtered by model for the model-scoped ones.

## Config

`~/.claude/usage-timeline.json`, created on first run:

| Key | Default | Meaning |
|-----|---------|---------|
| `port` | `7373` | Server port |
| `refresh_ms` | `2000` | Scan and push interval |
| `retention_days` | `30` | How much history to keep and index |
| `scan_bytes_per_pass` | `50331648` | Backfill throughput cap per tick, so the server stays responsive |
| `prompt_text_chars` | `200` | Prompt text kept per row |
| `alerts.enabled` | `false` | Desktop notifications for the limits below (macOS, or Linux with `notify-send`) |
| `alerts.five_hour_pct` | `[80, 95]` | Notify when the 5-hour limit crosses each level, once per window |
| `alerts.five_hour_early_minutes` | `30` | Notify when the current pace fills the 5-hour limit at least this long before its reset; `0` turns it off |
| `alerts.five_hour_early_from_pct` | `40` | Ignore that pace warning below this level |
| `alerts.weekly_pct` | `[75, 90]` | Same as `five_hour_pct`, for each weekly limit, from sampled values only |
| `alerts.reset_after_pct` | `80` | Notify when a 5-hour window that reached this level resets; `0` turns it off |

State lives in `~/.cache/usage-timeline/`: `store.json` (rollups, prompts, quota samples, file offsets), `seen.tsv` (dedupe ids), `token` (ingest secret). Delete the directory to force a clean rebuild.

## Endpoints

- `GET /` dashboard
- `GET /data` latest snapshot as JSON
- `GET /stream` Server-Sent Events, one message per change
- `POST /ingest` quota snapshot (`get_usage` output, or a `rate_limits` object)

Bound to `127.0.0.1`. Every request must arrive with a `localhost` / `127.0.0.1` Host header and, if it carries an Origin, the dashboard's own — that blocks DNS-rebinding attempts to read your prompt text from a web page. `/ingest` additionally requires `content-type: application/json` and an `x-timeline-token` header; the token is generated on first run in `~/.cache/usage-timeline/token` (mode 0600), so a page you happen to visit cannot post fake usage numbers into your dashboard.

## Limits

- The percentages are account-wide and include Claude app chat; the token history only covers Claude Code, so the two will not reconcile exactly.
- Snapshots are taken on demand, not sampled continuously.
- A session resumed or forked from another is deduped by message id, so shared history is not double counted.
