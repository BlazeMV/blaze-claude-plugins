# usage-timeline: accuracy round

Goal: attribution, projections and sampler health are right, and the dashboard shows the week, prompt history and what drives usage.

## Steps

- [x] Prompts: accept array content (desktop), strip client wrappers (`<system-reminder>`, `<artifact-view-context>`, `<!-- -->`), count prompt-type slash commands, skip interrupts. Store version 7, full re-index. Also counts session briefs (`host_synthetic`) and pasted content.
- [x] Burn rate from slots, filtered by model for model-scoped limits.
- [x] Sampler: idle `0% used` line is not an error; close stdin; report the real failure reason.
- [x] Quota history: thin samples older than 2 days to one per 30 min, keep samples and slots 42 days.
- [x] Idle window as a state: chip stays at 0%, a window opens on first use at the reset-minute grid, one sample is taken when it reopens. Store version 8.
- [x] Weekly graph: all-models and Fable lines (Dunn `usage-timeline-weekly-graph`). Projection is a cone from 7-day average to last-24h pace.
- [x] Prompt history beyond the current window, with a "% 5h" column. Also a "% week" column and today / this week scopes.
- [ ] Per-model weights fitted from samples.
- [x] Idle cost: back off scanning and pushing with no client, dedupe snapshots. Also stops the scanner holding every chunk it read.
- [x] Limit alerts (macOS notification). Off by default, `alerts` block in the config.
- [x] `/usage` breakdown ingest (Dunn `usage-timeline-usage-breakdown-ingest`). Latest block only; `/usage` gives no per-session split.

## Done criteria

- A desktop prompt with an attachment or a quoted reply gets its own row and its own tokens.
- Fable weekly projection moves only with Fable usage.
- An idle 5h window leaves no error in the header or `server.log`, and shows as idle instead of losing its chip.
- Weekly off-dashboard band appears once 4 past weekly windows exist.
- The week panel draws both weekly limits with a projection range to reset.
- Clicking a day lists that day's prompts with their share of the 5h and weekly limits.
- With no page open the server scans every 15 s, and a full re-index no longer leaves gigabytes resident.
- With `alerts.enabled`, each limit crossing notifies once per window.
- The latest `/usage` breakdown shows in its own panel.
