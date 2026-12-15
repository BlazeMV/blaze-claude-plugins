import { slotKey, SLOT_MS } from './store.mjs'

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

export function weightedInRange(state, start, end, match) {
  if (end <= start) return 0
  let w = 0
  // Slots are prorated by overlap: counting a boundary slot whole would let
  // two adjacent ranges each claim it, and that double-count lands straight
  // in the projection.
  for (let k = slotKey(start); k <= slotKey(end); k++) {
    const s = state.slots[k]
    if (!s) continue
    const lo = k * SLOT_MS
    const overlap = Math.min(end, lo + SLOT_MS) - Math.max(start, lo)
    if (overlap <= 0) continue
    const frac = overlap / SLOT_MS
    if (!match) { w += weigh(s.tok) * frac; continue }
    for (const [model, tk] of Object.entries(s.byModel)) if (match(model)) w += weigh(tk) * frac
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
    rows.push({ t: s.t, pct: w.pct, resetsAt: w.resetsAt })
    groups.set(boundary, rows)
  }

  // A window opens at 0%, so its newest sample gives the whole line: the
  // intercept is known, not fitted. Anchoring there beats a delta between two
  // samples minutes apart, where whole-number percentages are most of the
  // signal, and it keeps the curve starting where the window actually did.
  const current = groups.size ? Math.max(...groups.keys()) : null
  const rows = current == null ? [] : (groups.get(current) || []).slice().sort((a, b) => a.t - b.t)
  const latest = rows[rows.length - 1]
  if (latest && latest.pct > 0) {
    // The sample's own resetsAt, not the rounded bucket: the series measures
    // from the exact boundary, and 10 minutes of usage is a visible offset.
    const used = weightedInRange(state, latest.resetsAt - spanMs(key), latest.t, match)
    if (used > 0) return { slope: latest.pct / used, samples: rows.length, method: 'window' }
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
      row.pctNow = Math.min(100, Math.max(0, (anchorFresh ? w.pct : 0) + cal.slope * usedSince))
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
