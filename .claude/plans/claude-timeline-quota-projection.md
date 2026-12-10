# claude-timeline: quota projection

Goal: the live 5h chart reads as "% of the 5-hour limit" with an ETA to hitting it, and weekly limits show what today added and where they land at reset.

## Decisions

- Limits are not raw-token linear (cache reads are ~99% of raw volume), so cost is a weighted token: `in×1 + c5×1.25 + c1×2 + read×0.1 + out×5`. `think` is a subset of `out`, never added twice.
- Percent is calibrated, not assumed: each `get_usage` sample gives `(pct, weighted tokens in that window)`, so slope = pct per weighted token. Median of available slopes per window key.
- Live percent anchors on the last reported pct and extrapolates only the delta since, so a fresh sample snaps the line to truth.
- Any constant bias in the weighted basis (unattributed background requests) is absorbed by the slope, since calibration and display use the same basis.
- 5h window uses per-prompt timestamps; weekly windows use daily buckets with model filtering for model-scoped limits.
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
