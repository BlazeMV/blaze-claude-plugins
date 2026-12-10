import { tok, addTok, totalTok, dayKey } from './store.mjs'
import { buildQuotaModel, promptCost, weigh } from './quota.mjs'

const WINDOW_MS = 5 * 3600 * 1000

function latestQuota(state) {
  const samples = state.quota.samples
  if (!samples.length) return null
  return samples[samples.length - 1]
}

function fiveHour(sample) {
  if (!sample) return null
  return sample.windows?.find(w => w.key === 'five_hour' || /5-hour/i.test(w.label || '')) || null
}

function resolveWindow(state, now) {
  const sample = latestQuota(state)
  const fh = fiveHour(sample)
  if (fh?.resetsAt) {
    // Windows are contiguous 5h blocks, so a reset that has already passed
    // still fixes the boundary of the window we are in now.
    let end = fh.resetsAt
    while (end <= now) end += WINDOW_MS
    return {
      start: end - WINDOW_MS,
      end,
      source: end === fh.resetsAt ? 'quota sample' : 'quota sample (rolled)',
    }
  }
  return { start: now - WINDOW_MS, end: now, source: 'rolling 5h' }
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
  const win = resolveWindow(state, now)

  const prompts = state.prompts
    .filter(p => p.ts >= win.start && p.ts <= win.end)
    .sort((a, b) => a.ts - b.ts)

  const quotaModel = buildQuotaModel(state, now)
  const fiveHourRow = quotaModel?.windows.find(w => w.key === 'five_hour') || null
  const slope5h = fiveHourRow?.slope || 0

  const liveTok = tok()
  let calls = 0
  const liveModels = {}
  const series = []
  let cumTok = 0
  let cumWeight = 0
  for (const p of prompts) {
    addTok(liveTok, p.tok)
    calls += p.calls
    for (const [m, n] of Object.entries(p.models)) liveModels[m] = (liveModels[m] || 0) + n
    cumTok += totalTok(p.tok)
    cumWeight += weigh(p.tok)
    series.push({ ts: p.ts, cumTok, cumWeight, cumPrompts: series.length + 1 })
  }

  // Pin the curve so its last point equals the anchored estimate; earlier
  // points then read back from the same slope.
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
    indexing: {
      pending: scan.pending || 0,
      lastBytes: scan.bytes || 0,
      bytesIndexed: state.stats.bytesIndexed,
      backfilling: (scan.pending || 0) > 0,
    },
    quota: quotaModel,
    live: {
      tok: liveTok,
      total: totalTok(liveTok),
      calls,
      promptCount: prompts.length,
      models: rank(liveModels, 6),
      agentTotal: prompts.reduce((s, p) => s + totalTok(p.agentTok), 0),
      series,
      pctNow: fiveHourRow?.pctNow ?? null,
      pctStart: series.length ? Math.max(0, pctOffset) : (fiveHourRow?.pctNow ?? 0),
      prompts: prompts.map(p => ({
        ts: p.ts, text: p.text, project: p.project,
        calls: p.calls, agentCalls: p.agentCalls,
        total: totalTok(p.tok), agentTotal: totalTok(p.agentTok),
        tok: p.tok,
        models: p.models,
        pct5h: slope5h ? slope5h * weigh(p.tok) : null,
        cost: promptCost(quotaModel, p),
      })),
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
