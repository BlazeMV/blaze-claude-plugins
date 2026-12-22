import { tok, addTok, totalTok, dayKey, slotKey, SLOT_MS } from './store.mjs'
import { buildQuotaModel, promptCost, weigh, weeklySeries } from './quota.mjs'
import { listErrors } from './errors.mjs'

const WINDOW_MS = 5 * 3600 * 1000

function promptView(p, costSlope5h, quotaModel) {
  const cost = promptCost(quotaModel, p)
  return {
    ts: p.ts, endTs: p.lastTs || p.ts, text: p.text, project: p.project, origin: p.origin || 'human',
    calls: p.calls, agentCalls: p.agentCalls,
    total: totalTok(p.tok), agentTotal: totalTok(p.agentTok),
    tok: p.tok,
    models: p.models,
    pct5h: costSlope5h ? costSlope5h * weigh(p.tok) : null,
    pctWeek: cost.find(c => c.key === 'seven_day')?.pct ?? null,
    cost,
  }
}

export function promptsInRange(state, from, to, limit = 2000) {
  const quotaModel = buildQuotaModel(state, Date.now())
  const fh = quotaModel?.windows.find(w => w.key === 'five_hour')
  const rows = state.prompts.filter(p => p.ts >= from && p.ts < to)
  rows.sort((a, b) => weigh(b.tok) - weigh(a.tok))
  return {
    from, to, count: rows.length,
    prompts: rows.slice(0, limit).map(p => promptView(p, fh?.costSlope || fh?.slope || 0, quotaModel)),
  }
}

function resolveWindow(row, now) {
  if (row?.resetsAt) {
    return { start: row.windowStart, end: row.resetsAt, source: row.rolled ? 'first use after reset' : 'quota sample' }
  }
  return { start: now - WINDOW_MS, end: now, source: row?.idle ? 'no open window, last 5h shown' : 'rolling 5h' }
}

function dayKeysBack(n, now) {
  const out = []
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  for (let i = n - 1; i >= 0; i--) out.push(dayKey(d.getTime() - i * 86400000))
  return out
}

function dayView(state, day) {
  const b = state.days[day]
  if (!b) return { day, total: 0, calls: 0, prompts: 0, agentTotal: 0, byModel: {}, byProject: {}, tok: tok() }
  const byModel = {}
  for (const [m, t] of Object.entries(b.byModel)) byModel[m] = totalTok(t)
  const byProject = {}
  for (const [pr, t] of Object.entries(b.byProject)) byProject[pr] = totalTok(t)
  return {
    day,
    total: totalTok(b.tok),
    calls: b.calls,
    prompts: b.prompts,
    agentTotal: totalTok(b.agentTok),
    unattributed: totalTok(b.unattributed),
    byModel,
    byProject,
    tok: b.tok,
  }
}

function rank(map, limit) {
  const rows = Object.entries(map).map(([name, t]) => ({ name, total: typeof t === 'number' ? t : totalTok(t) }))
  rows.sort((a, b) => b.total - a.total)
  if (rows.length <= limit) return rows
  const head = rows.slice(0, limit)
  const rest = rows.slice(limit).reduce((s, r) => s + r.total, 0)
  if (rest) head.push({ name: 'other', total: rest })
  return head
}

export function buildSnapshot(state, cfg, scan = {}) {
  const now = Date.now()
  const quotaModel = buildQuotaModel(state, now)
  // Mid-backfill the measured side is short by whatever is still unread, and
  // every missing token reads as usage from somewhere else.
  if (quotaModel && (scan.pending || 0) > 0) {
    for (const w of quotaModel.windows) { w.offPct = null; w.trackedPct = null }
  }
  const fiveHourRow = quotaModel?.windows.find(w => w.key === 'five_hour') || null
  const win = resolveWindow(fiveHourRow, now)

  const prompts = state.prompts
    .filter(p => p.ts >= win.start && p.ts <= win.end)
    .sort((a, b) => a.ts - b.ts)

  const slope5h = fiveHourRow?.slope || 0
  const costSlope5h = fiveHourRow?.costSlope || slope5h

  // The window is summed from slots, so usage that matched no prompt still
  // counts; attributing it was never a condition of it spending quota.
  const liveTok = tok()
  const liveModels = {}
  let calls = 0
  const series = []
  let cumTok = 0
  let cumWeight = 0
  for (let k = slotKey(win.start); k <= slotKey(win.end); k++) {
    const slot = state.slots[k]
    if (!slot) continue
    const lo = k * SLOT_MS
    const overlap = Math.min(Math.min(win.end, now), lo + SLOT_MS) - Math.max(win.start, lo)
    if (overlap <= 0) continue
    const frac = overlap / SLOT_MS
    addTok(liveTok, slot.tok)
    calls += slot.calls
    for (const [m, st] of Object.entries(slot.byModel)) {
      liveModels[m] = (liveModels[m] || 0) + totalTok(st)
    }
    cumTok += totalTok(slot.tok)
    cumWeight += weigh(slot.tok) * frac
    series.push({ ts: lo, cumTok, cumWeight })
  }

  const pctOffset = fiveHourRow ? (fiveHourRow.pctNow || 0) - slope5h * cumWeight : 0
  for (const s of series) s.pct = Math.max(0, pctOffset + slope5h * s.cumWeight)

  const days7 = dayKeysBack(7, now).map(d => dayView(state, d))
  const days30 = dayKeysBack(cfg.retention_days, now).map(d => dayView(state, d))

  const modelTotals = {}
  const projectTotals = {}
  for (const day of dayKeysBack(cfg.retention_days, now)) {
    const b = state.days[day]
    if (!b) continue
    for (const [m, t] of Object.entries(b.byModel)) modelTotals[m] = (modelTotals[m] || 0) + totalTok(t)
    for (const [pr, t] of Object.entries(b.byProject)) projectTotals[pr] = (projectTotals[pr] || 0) + totalTok(t)
  }

  const today = dayView(state, dayKey(now))

  return {
    generatedAt: now,
    window: win,
    retentionDays: cfg.retention_days,
    errors: listErrors(now),
    indexing: {
      pending: scan.pending || 0,
      lastBytes: scan.bytes || 0,
      bytesIndexed: state.stats.bytesIndexed,
      backfilling: (scan.pending || 0) > 0,
    },
    quota: quotaModel,
    weekly: quotaModel ? weeklySeries(state, quotaModel) : null,
    breakdown: state.quota.breakdown || null,
    live: {
      tok: liveTok,
      total: totalTok(liveTok),
      calls,
      promptCount: prompts.length,
      models: rank(liveModels, 6),
      agentTotal: prompts.reduce((s, p) => s + totalTok(p.agentTok), 0),
      promptTotal: prompts.reduce((s, p) => s + totalTok(p.tok), 0),
      untied: Math.max(0, totalTok(liveTok) - prompts.reduce((s, p) => s + totalTok(p.tok), 0)),
      series,
      pctNow: fiveHourRow?.pctNow ?? null,
      pctStart: series.length ? Math.max(0, pctOffset) : (fiveHourRow?.pctNow ?? 0),
      prompts: prompts.map(p => promptView(p, costSlope5h, quotaModel)),
    },
    today: { total: today.total, calls: today.calls, prompts: today.prompts, unattributed: today.unattributed },
    week: { days: days7, total: days7.reduce((s, d) => s + d.total, 0) },
    month: {
      days: days30,
      total: days30.reduce((s, d) => s + d.total, 0),
      byModel: rank(modelTotals, 6),
      byProject: rank(projectTotals, 8),
    },
  }
}
