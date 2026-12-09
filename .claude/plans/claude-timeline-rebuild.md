# claude-timeline rebuild (0.3.0)

Goal: drive the dashboard from transcripts instead of a statusLine wrapper, with 30d token history and quota percentages sampled on demand.

## Decisions

- Source of truth: `~/.claude/projects/**/*.jsonl`, including `<session>/subagents/agent-*.jsonl`.
- Tokens only. No pricing, no weighted-token metric.
- 30d retention via daily rollups + incremental byte-offset index.
- No statusLine wrapper. Plugin never writes `~/.claude/settings.json`.
- Quota row comes from a `get_usage` snapshot written when `/claude-timeline:timeline` runs.

## Steps

- [x] Strip the capture path: delete `capture.mjs`, `setup.mjs`, `commands/timeline-setup.md`; drop `source` and `downstream_statusline` from config, migrating existing files.
- [x] Incremental indexer: per-file `{ino, size, offset, mtime}` in `~/.cache/claude-timeline/store.json`; read only appended bytes; full re-read when size shrinks or inode changes.
- [x] Usage extraction per `assistant` row: `model`, `requestedModel`, `effort`, `speed`, `service_tier`, `input`, `cache_creation.ephemeral_5m/1h`, `cache_read`, `output`, `output_tokens_details.thinking_tokens`, `server_tool_use.web_search/web_fetch_requests`. Dedupe by `uuid`, then by `message.id` keeping the largest.
- [x] Prompt detection from `promptSource` / `origin` / `turnOrigin` / `isSidechain` instead of `startsWith('<')`; ignore `api-request*`, `attachment`, `data-flow-records`, `last-prompt`, `queue-operation`.
- [x] Subagent attribution: resolve `subagents/agent-*.jsonl` to the parent session and turn, fold into the owning prompt, keep an agent-vs-main split.
- [x] Rollups: daily buckets keyed `(day, model, project)` plus per-session detail for the live 5h window; prune past 30d on write.
- [x] Quota snapshots: `/claude-timeline:timeline` calls `get_usage` and posts it to `/ingest`; store `{t, source, windows[]}`; render 5h, weekly all-models, model-scoped and credits with sample age; hide the row when no snapshot exists.
- [x] Dashboard views: live 5h timeline, 7d bars against weekly caps, 30d trend by model and project, per-prompt table with agent split. Added a third grouping by token type, since cache reads are ~99% of volume.
- [x] Server: keep the single-file node http server, add `POST /ingest`.
- [x] README rewrite, version 0.3.0, remove every `timeline-setup` reference.
- [x] Verify: indexer totals match a cold full scan; idle refresh reads ~0 new bytes; subagent rows land under the right prompt.

## Done criteria

- Tokens render for the current 5h window and the 30d trend with no statusLine installed and `settings.json` untouched.
- Subagent tokens appear under their parent prompt and totals match a full rescan.
- Quota row shows every window the account reports, with age, and disappears cleanly when unsampled.
- Second refresh of an idle session reads no new transcript bytes.
- `capture.mjs`, `setup.mjs` and `timeline-setup` are gone.
