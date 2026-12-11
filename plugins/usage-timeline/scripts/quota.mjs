import { dayKey } from './store.mjs'

const HOUR = 3600 * 1000
const DAY = 24 * HOUR

// Limits are not raw-token linear: cache reads dominate raw volume but cost
// little, so percent is calibrated against this weighted token instead.
// `think` is a subset of `out` and is deliberately not added again.
const WEIGHTS = { in: 1, c5: 1.25, c1: 2, read: 0.1, out: 5 }

export function weigh(t) {
  if (!t) return 0
  return t.in * WEIGHTS.in + t.c5 * WEIGHTS.c5 + t.c1 * WEIGHTS.c1 + t.read * WEIGHTS.read + t.out * WEIGHTS.out
}

export function spanMs(key) {
  return key === 'five_hour' ? 5 * HOUR : 7 * DAY
}

export function modelMatch(key) {
  const m = /^seven_day_(.+)$/.exec(key || '')
  if (!m) return null
  const name = m[1]
  const re = new RegExp(name.replace(/[^a-z0-9]+/gi, '.*'), 'i')
  return model => re.test(model || '')
}

function dayWeighted(bucket, match) {
  if (!bucket) return 0
  if (!match) return weigh(bucket.tok)
  let w = 0
  for (const [model, t] of Object.entries(bucket.byModel || {})) if (match(model)) w += weigh(t)
  return w
}

// Fraction of a day's prompt weight that falls inside [start, end].
function dayFraction(state, day, start, end) {
  let inRange = 0, total = 0
  for (const p of state.prompts) {
    if (p.key !== day) continue
    const w = weigh(p.tok)
    total += w
    if (p.ts >= start && p.ts <= end) inRange += w
  }
  if (total > 0) return inRange / total
  const d = new Date(`${day}T00:00:00`).getTime()
  if (Number.isNaN(d)) return 1
  const lo = Math.max(d, start), hi = Math.min(d + DAY, end)
  return hi <= lo ? 0 : (hi - lo) / DAY
}

export function weightedInRange(state, start, end, match) {
  // Short ranges resolve from prompts directly; only model-scoped ones need
  // the daily buckets, which carry the per-model split.
  if (end - start <= 8 * HOUR && !match) {
    let w = 0
    for (const p of state.prompts) if (p.ts >= start && p.ts <= end) w += weigh(p.tok)
    return w
  }
  let w = 0
  for (let t = start; t < end + DAY; t += DAY) {
    const day = dayKey(t)
    const bucket = state.days[day]
    if (!bucket) continue
    const full = dayWeighted(bucket, match)
    if (!full) continue
    const dayStart = new Date(`${day}T00:00:00`).getTime()
    const partial = dayStart < start || dayStart + DAY > end
    w += partial ? full * dayFraction(state, day, start, end) : full
    if (dayStart > end) break
  }
  return w
}

function sampleWindow(sample, key) {
  return (sample.windows || []).find(w => w.key === key) || null
}

// Two samples inside one window give the cleanest slope: the delta cancels
// whatever the window already held and whatever usage never reached a prompt.
// Falling back to pct-since-window-start assumes both are zero, which reads
// ~45% steep in practice.
export function calibrate(state, key) {
  const match = modelMatch(key)
  const groups = new Map()
  for (const s of state.quota.samples) {
    const w = sampleWindow(s, key)
    if (!w || w.pct == null || !w.resetsAt) continue
    // resetsAt carries the call's own clock, so one window reads as a
    // different boundary each sample. Windows are hours apart, so a 10-minute
    // bucket merges the jitter without merging real windows.
    const boundary = Math.round(w.resetsAt / 600000)
    const rows = groups.get(boundary) || []
    rows.push({ t: s.t, pct: w.pct })
    groups.set(boundary, rows)
  }

  const pairs = []
  for (const rows of groups.values()) {
    rows.sort((a, b) => a.t - b.t)
    for (let i = 1; i < rows.length; i++) {
      const dPct = rows[i].pct - rows[i - 1].pct
      if (dPct <= 0) continue
      const dWeight = weightedInRange(state, rows[i - 1].t, rows[i].t, match)
      if (dWeight <= 0) continue
      pairs.push({ slope: dPct / dWeight, weight: dPct })
    }
  }
  // Reported percentages are whole numbers, so a 2-point delta carries up to
  // 50% rounding error. Trust pairs only once they add up, and weight each by
  // the size of its delta.
  const totalDelta = pairs.reduce((a, p) => a + p.weight, 0)
  if (pairs.length && totalDelta >= 5) {
    const total = totalDelta
    return {
      slope: pairs.reduce((a, p) => a + p.slope * p.weight, 0) / total,
      samples: pairs.length,
      method: 'pairs',
    }
  }

  const slopes = []
  for (const s of state.quota.samples) {
    const w = sampleWindow(s, key)
    if (!w || !w.pct || !w.resetsAt) continue
    const start = w.resetsAt - spanMs(key)
    if (s.t <= start) continue
    const used = weightedInRange(state, start, s.t, match)
    if (used <= 0) continue
    slopes.push(w.pct / used)
  }
  if (!slopes.length) return null
  slopes.sort((a, b) => a - b)
  return { slope: slopes[Math.floor(slopes.length / 2)], samples: slopes.length, method: 'origin' }
}

// Weighted tokens per minute over the trailing `lookbackMs`, measured from the
// first prompt in that span so a quiet gap doesn't read as a high rate.
export function burnRate(state, now, lookbackMs) {
  const start = now - lookbackMs
  let w = 0, first = null
  for (const p of state.prompts) {
    if (p.ts < start || p.ts > now) continue
    if (first === null) first = p.ts
    w += weigh(p.tok)
  }
  if (!w || first === null) return 0
  const minutes = Math.max(1, (now - first) / 60000)
  return w / minutes
}

export function buildQuotaModel(state, now) {
  const samples = state.quota.samples
  if (!samples.length) return null
  const latest = samples[samples.length - 1]
  const out = []

  for (const w of latest.windows || []) {
    const key = w.key
    const cal = calibrate(state, key)
    const span = spanMs(key)
    const match = modelMatch(key)
    // A sample older than its own window means the limit has since reset;
    // roll the boundary forward so the estimate restarts from zero.
    let end = w.resetsAt || null
    while (end && end <= now) end += span
    const rolled = !!w.resetsAt && end !== w.resetsAt
    const start = end ? end - span : now - span
    const row = {
      key, label: w.label, pct: w.pct, resetsAt: end,
      sampledAt: latest.t,
      calibrated: !!cal,
      slope: cal?.slope || null,
      calSamples: cal?.samples || 0,
      calMethod: cal?.method || null,
      pctNow: w.pct, estimated: false, rolled: false,
      addedToday: null, etaAt: null, pctAtReset: null, ratePctPerHour: null,
    }

    if (cal && end) {
      const anchorFresh = !rolled && latest.t >= start
      const usedSince = anchorFresh
        ? weightedInRange(state, latest.t, now, match)
        : weightedInRange(state, start, now, match)
      row.pctNow = Math.max(0, (anchorFresh ? w.pct : 0) + cal.slope * usedSince)
      row.estimated = usedSince > 0 || rolled
      row.rolled = rolled
      row.windowStart = start

      const lookback = key === 'five_hour' ? 45 * 60 * 1000 : DAY
      const rate = burnRate(state, now, lookback) * cal.slope // pct per minute
      row.ratePctPerHour = rate * 60
      const msToReset = end - now
      if (rate > 0) {
        const remaining = 100 - row.pctNow
        const etaMs = (remaining / rate) * 60000
        row.pctAtReset = Math.min(100, row.pctNow + rate * (msToReset / 60000))
        if (remaining > 0 && etaMs < msToReset) row.etaAt = now + etaMs
      } else {
        row.pctAtReset = row.pctNow
      }

      if (key !== 'five_hour') {
        const todayStart = new Date(new Date(now).setHours(0, 0, 0, 0)).getTime()
        row.addedToday = cal.slope * weightedInRange(state, Math.max(todayStart, start), now, match)
      }
    }
    out.push(row)
  }

  return { sampledAt: latest.t, source: latest.source, windows: out, credits: latest.credits || null, plan: latest.plan || null }
}

export function promptCost(model, p) {
  if (!model) return []
  const w = weigh(p.tok)
  const out = []
  for (const row of model.windows) {
    if (!row.slope) continue
    const match = modelMatch(row.key)
    if (match) {
      const used = Object.keys(p.models || {}).some(m => match(m))
      if (!used) continue
    }
    out.push({ key: row.key, label: row.label, pct: row.slope * w })
  }
  return out
}
