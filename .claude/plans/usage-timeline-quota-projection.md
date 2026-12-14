# usage-timeline: quota projection

Goal: the live 5h chart reads as "% of the 5-hour limit" with an ETA to hitting it, and weekly limits show what today added and where they land at reset.

## Decisions

- Limits are not raw-token linear (cache reads are ~99% of raw volume), so cost is a weighted token: `in×1 + c5×1.25 + c1×2 + read×0.1 + out×5`. `think` is a subset of `out`, never added twice.
- Percent is calibrated, not assumed. Preferred slope is `Δpct ÷ Δweighted` between two samples **in the window being modelled**, weighted by delta size and gated on the deltas totalling 5 points, since reported percentages are whole numbers. Below that gate, `pct ÷ tokens-since-window-start`. Pairs from other windows are not blended in: they measure a different model mix.
- Live percent anchors on the last reported pct and extrapolates only the delta since, so a fresh sample snaps the line to truth.
- Windows are summed from 10-minute slots holding every assistant message, attributed or not. Attribution decides which prompt gets *credited*, never whether usage *counts*: the earlier prompt-only basis hid two thirds of a window and pushed the gap into a phantom starting offset.
- Residual offset is the honest error bar for the weights (`read` 0.1 / `out` 5 vs the real per-model cost), not something to hide: ~8pp against a measured 93%.
- 5h window uses per-prompt timestamps; weekly windows use daily buckets with model filtering for model-scoped limits.
- Window boundaries are bucketed to 10 minutes when grouping samples: `resetsAt` carries each call's own clock, so one window otherwise reads as a new boundary every sample.
- Everything derived is labelled an estimate, with the calibration shown.

## Steps

- [x] `scripts/quota.mjs`: weighting, per-key window spans, model filters, weighted-tokens-in-range, slope calibration, burn rate, ETA.
- [x] `analyze.mjs`: add a `quotaModel` block per window (sampled pct, estimated now, added today, ETA, pct at reset, calibration) and per-prompt limit cost.
- [x] Live chart on a 0-100% axis: ceiling at 100%, prompt markers sized by their share of the limit, dashed projection to the crossing or to reset.
- [x] Weekly chips: today's contribution and projected pct at reset for all-models and each model-scoped limit.
- [x] Fall back to the token chart when no sample has ever been taken.
- [x] Verify against live data; confirm a fresh sample snaps the estimate.

## Done criteria

- Chart answers "how close am I" and "when do I hit it" without reading numbers off a table.
- Prompt tooltip states that prompt's cost as % of 5h and of each weekly limit.
- Header states estimated pct now and either the crossing time or that the window resets first.
- Zero quota samples renders the old token view with no errors.
