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

function slotWeight(slot, match) {
  if (!match) return weigh(slot.tok)
  let w = 0
  for (const [model, tk] of Object.entries(slot.byModel)) if (match(model)) w += weigh(tk)
  return w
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
    w += slotWeight(s, match) * (overlap / SLOT_MS)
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
// resetsAt carries the call's own clock, so one window reads as a different
// boundary each sample. Windows are hours apart, so a 10-minute bucket merges
// the jitter without merging real windows.
export function windowBoundary(resetsAt) {
  return Math.round(resetsAt / 600000)
}

function groupByWindow(state, key) {
  const groups = new Map()
  for (const s of state.quota.samples) {
    const w = sampleWindow(s, key)
    if (!w || w.pct == null || !w.resetsAt) continue
    const boundary = windowBoundary(w.resetsAt)
    const rows = groups.get(boundary) || []
    rows.push({ t: s.t, pct: w.pct, resetsAt: w.resetsAt })
    groups.set(boundary, rows)
  }
  for (const rows of groups.values()) rows.sort((a, b) => a.t - b.t)
  return groups
}

export function calibrate(state, key) {
  const match = modelMatch(key)
  const groups = groupByWindow(state, key)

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

// Percentages arrive as whole numbers: at 10% a half-point of rounding is
// already 5% of the reading, and below that the noise is larger than the gap
// a baseline exists to measure.
const BASELINE_MIN_PCT = 10
const BASELINE_MIN_WINDOWS = 4
const BASELINE_QUANTILE = 0.2
const PCT_ROUNDING = 0.5

// A window's implied slope is (tracked% + untracked%) / tracked tokens, so it
// can only read high: claude.ai chat spends the same quota and leaves no
// transcript behind. The low quantile across past windows is the closest thing
// to a chat-free measurement of what a weighted token really costs. The window
// being measured is left out, or its own untracked usage would raise the bar
// it is judged against.
export function baselineSlope(state, key, excludeBoundary = null) {
  const match = modelMatch(key)
  const slopes = []
  for (const [boundary, rows] of groupByWindow(state, key)) {
    if (boundary === excludeBoundary) continue
    const latest = rows[rows.length - 1]
    if (!latest || latest.pct < BASELINE_MIN_PCT) continue
    const used = weightedInRange(state, latest.resetsAt - spanMs(key), latest.t, match)
    if (used <= 0) continue
    slopes.push(latest.pct / used)
  }
  if (slopes.length < BASELINE_MIN_WINDOWS) return null
  slopes.sort((a, b) => a - b)
  return { slope: slopes[Math.floor(BASELINE_QUANTILE * (slopes.length - 1))], windows: slopes.length }
}

// Weighted tokens per minute since the first call in the trailing `lookbackMs`.
// Was summed from prompts, which book a whole run at its start and carry no model split.
export function burnRate(state, now, lookbackMs, match) {
  const start = now - lookbackMs
  const edge = slotKey(start)
  let w = 0, first = null
  for (let k = edge; k <= slotKey(now); k++) {
    const s = state.slots[k]
    const sw = s ? slotWeight(s, match) : 0
    if (!sw) continue
    const t0 = s.t0 || k * SLOT_MS
    // Only the slot the lookback cuts through holds usage from before it.
    const cut = k === edge && t0 < start
    if (first === null) first = cut ? start : t0
    w += cut ? sw * ((k + 1) * SLOT_MS - start) / SLOT_MS : sw
  }
  if (!w) return 0
  return w / Math.max(1, (now - first) / 60000)
}

function firstUseAfter(state, t, now, match) {
  for (let k = slotKey(t); k <= slotKey(now); k++) {
    const s = state.slots[k]
    if (!s || !slotWeight(s, match)) continue
    if (s.t0 >= t) return s.t0
    // A slot straddling t keeps only its first and last call, so t stands in.
    if (s.t1 >= t) return t
  }
  return null
}

// Every reset seen so far lands on one minute of the hour, so a window that
// opens on first use is taken to start on that grid.
function gridFloor(state, key, t) {
  for (let i = state.quota.samples.length - 1; i >= 0; i--) {
    const r = sampleWindow(state.quota.samples[i], key)?.resetsAt
    if (r) return t - (((t - r) % HOUR) + HOUR) % HOUR
  }
  return t
}

// Was rolled forward in whole spans: a window opens on the first call after
// the last one closed, so an idle gap moves the boundary.
function windowNow(state, w, sampledAt, now, match) {
  const span = spanMs(w.key)
  if (w.resetsAt > now) return { start: w.resetsAt - span, end: w.resetsAt, rolled: false, idle: false }
  if (!w.resetsAt && w.pct > 0) return { start: null, end: null, rolled: false, idle: false }
  let closedAt = w.resetsAt || sampledAt
  for (;;) {
    const first = firstUseAfter(state, closedAt, now, match)
    if (first == null) return { start: null, end: null, rolled: false, idle: true }
    const start = gridFloor(state, w.key, first)
    if (start + span > now) return { start, end: start + span, rolled: true, idle: false }
    closedAt = start + span
  }
}

function project(pctNow, ratePerMin, now, end) {
  const atReset = Math.min(100, pctNow + ratePerMin * ((end - now) / 60000))
  const etaMs = ratePerMin > 0 ? ((100 - pctNow) / ratePerMin) * 60000 : Infinity
  return { atReset, etaAt: pctNow < 100 && etaMs < end - now ? now + etaMs : null }
}

export function weeklySeries(state, model) {
  const rows = model.windows.filter(w => w.key !== 'five_hour' && w.resetsAt)
  const main = rows.find(w => w.key === 'seven_day') || rows[0]
  if (!main) return null
  const series = rows.map(row => {
    const boundary = windowBoundary(row.resetsAt)
    const points = []
    let prev = null
    if (!row.rolled) for (const s of state.quota.samples) {
      const w = sampleWindow(s, row.key)
      if (!w || w.pct == null || !w.resetsAt || windowBoundary(w.resetsAt) !== boundary) continue
      const last = points[points.length - 1]
      if (!last || last[1] !== w.pct) {
        // The end of a plateau is kept too, or a flat night draws as a slow climb.
        if (last && prev && prev[0] !== last[0]) points.push(prev)
        points.push([s.t, w.pct])
      }
      prev = [s.t, w.pct]
    }
    if (prev && prev[0] !== points[points.length - 1][0]) points.push(prev)
    return {
      key: row.key, label: row.label, start: row.windowStart, end: row.resetsAt, points,
      pctNow: row.pctNow, low: row.projLow, high: row.projHigh, etaAt: row.etaAt, etaLateAt: row.etaLateAt,
    }
  })
  return { start: main.windowStart, end: main.resetsAt, series }
}

export function buildQuotaModel(state, now) {
  const samples = state.quota.samples
  if (!samples.length) return null
  const latest = samples[samples.length - 1]
  const out = []
  let histStart = now
  for (const k in state.slots) if (k * SLOT_MS < histStart) histStart = k * SLOT_MS

  for (const w of latest.windows || []) {
    const key = w.key
    const cal = calibrate(state, key)
    const match = modelMatch(key)
    const { start, end, rolled, idle } = windowNow(state, w, latest.t, now, match)
    const row = {
      key, label: w.label, pct: w.pct, resetsAt: end, windowStart: start,
      sampledAt: latest.t,
      calibrated: !!cal,
      slope: cal?.slope || null,
      calSamples: cal?.samples || 0,
      calMethod: cal?.method || null,
      pctNow: idle ? 0 : w.pct, estimated: false, rolled: false, idle,
      addedToday: null, etaAt: null, pctAtReset: null, ratePctPerHour: null,
      projLow: null, projHigh: null, etaLateAt: null, fastPace: null,
      costSlope: null, baselineSlope: null, baselineWindows: 0,
      trackedPct: null, offPct: null,
    }

    if (cal && end) {
      const anchorFresh = !rolled && latest.t >= start
      const usedSince = anchorFresh
        ? weightedInRange(state, latest.t, now, match)
        : weightedInRange(state, start, now, match)
      row.pctNow = Math.min(100, Math.max(0, (anchorFresh ? w.pct : 0) + cal.slope * usedSince))
      row.estimated = usedSince > 0 || rolled
      row.rolled = rolled

      // Projections stay on the fitted slope: it is what the limit actually
      // does. Per-token cost moves to the baseline, so a prompt is not billed
      // for usage that never came from a prompt.
      const base = baselineSlope(state, key, w.resetsAt ? windowBoundary(w.resetsAt) : null)
      row.costSlope = base?.slope || cal.slope
      if (base && !rolled && w.pct > 0 && latest.t >= start) {
        const tracked = base.slope * weightedInRange(state, start, latest.t, match)
        row.baselineSlope = base.slope
        row.baselineWindows = base.windows
        row.trackedPct = Math.min(w.pct, tracked)
        row.offPct = Math.max(0, w.pct - tracked - PCT_ROUNDING)
      }

      const lookback = key === 'five_hour' ? 45 * 60 * 1000 : DAY
      const rate = burnRate(state, now, lookback, match) * cal.slope // pct per minute
      row.ratePctPerHour = rate * 60
      const recent = project(row.pctNow, rate, now, end)
      row.pctAtReset = recent.atReset
      row.etaAt = recent.etaAt

      if (key !== 'five_hour') {
        const todayStart = new Date(new Date(now).setHours(0, 0, 0, 0)).getTime()
        row.addedToday = row.costSlope * weightedInRange(state, Math.max(todayStart, start), now, match)

        const from = Math.max(now - 7 * DAY, histStart)
        const weekRate = cal.slope * weightedInRange(state, from, now, match) / Math.max(1, (now - from) / 60000)
        const week = project(row.pctNow, weekRate, now, end)
        const [slow, fast] = weekRate > rate ? [recent, week] : [week, recent]
        row.projLow = slow.atReset
        row.projHigh = fast.atReset
        row.etaAt = fast.etaAt
        row.etaLateAt = slow.etaAt
        row.fastPace = weekRate > rate ? '7-day pace' : "today's pace"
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
    let share = 1
    if (match) {
      // Was all or nothing: one call to the model billed the whole prompt to its limit.
      let hit = 0, all = 0
      for (const [m, n] of Object.entries(p.models || {})) { all += n; if (match(m)) hit += n }
      if (!hit) continue
      share = hit / all
    }
    out.push({ key: row.key, label: row.label, pct: (row.costSlope || row.slope) * w * share })
  }
  return out
}
