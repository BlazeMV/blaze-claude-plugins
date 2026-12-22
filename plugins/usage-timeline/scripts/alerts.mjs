import { execFile } from 'child_process'
import { recordError } from './errors.mjs'
import { windowBoundary } from './quota.mjs'

const KEEP_MS = 8 * 86400000

function notify(title, body) {
  const done = err => { if (err) recordError('alert', `notification not sent: ${err.message}`) }
  if (process.platform === 'darwin') {
    const script = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv)', 'end run']
    execFile('osascript', [...script.flatMap(l => ['-e', l]), title, body], { timeout: 10000 }, done)
  } else if (process.platform === 'linux') {
    execFile('notify-send', [title, body], { timeout: 10000 }, done)
  } else {
    done(new Error(`no notifier for ${process.platform}`))
  }
}

const HM = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
const clock = t => new Date(t).toLocaleTimeString([], HM)
const cap = s => s[0].toUpperCase() + s.slice(1)

function span(ms) {
  const m = Math.max(0, Math.round(ms / 60000))
  if (m >= 2880) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`
}

export function checkAlerts(state, snap, cfg, now = Date.now(), send = notify) {
  const a = cfg.alerts
  if (!a?.enabled || !snap.quota || snap.indexing?.backfilling) return []
  const mem = state.alerts || (state.alerts = { fired: {}, open: null })
  const out = []
  const once = (id, title, body) => {
    if (mem.fired[id]) return
    mem.fired[id] = now
    out.push({ title, body })
  }
  const levels = (list, pct, base, title, body) => {
    const hit = (list || []).filter(t => t > 0 && pct >= t).sort((x, y) => y - x)
    if (!hit.length) return
    // Only the highest level reached speaks; the ones below it are spent with it.
    const top = `${base}:${hit[0]}`
    if (!mem.fired[top]) out.push({ title, body })
    for (const t of hit) mem.fired[`${base}:${t}`] = mem.fired[`${base}:${t}`] || now
  }

  for (const w of snap.quota.windows) {
    const fiveHour = w.key === 'five_hour'
    if (fiveHour && mem.open && now >= mem.open.end) {
      if (a.reset_after_pct > 0 && mem.open.peak >= a.reset_after_pct) {
        once(`reset:${mem.open.boundary}`, '5-hour limit reset', `The last window ended at ${Math.round(mem.open.peak)}%. A new one opens on your next message.`)
      }
      mem.open = null
    }
    if (!w.resetsAt || w.idle || w.resetsAt <= now) continue
    const boundary = windowBoundary(w.resetsAt)
    const base = `${w.key}:${boundary}`
    const resets = `resets ${fiveHour ? clock(w.resetsAt) : new Date(w.resetsAt).toLocaleString([], { weekday: 'short', ...HM })} (in ${span(w.resetsAt - now)})`

    if (!fiveHour) {
      // The sampled figure, so a weekly alert never rests on an estimate.
      if (!w.rolled) levels(a.weekly_pct, w.pct, base, `${w.label} at ${Math.round(w.pct)}%`, `${cap(resets)}.`)
      continue
    }

    const pct = w.pctNow
    const peak = mem.open?.boundary === boundary ? Math.max(mem.open.peak, pct) : pct
    mem.open = { boundary, end: w.resetsAt, peak }
    const pace = w.etaAt ? `Full at ${clock(w.etaAt)} at this pace, ${resets}.` : `${cap(resets)}.`
    levels(a.five_hour_pct, pct, base, `5-hour limit at ${Math.round(pct)}%`, pace)

    const early = a.five_hour_early_minutes * 60000
    if (early > 0 && w.etaAt && w.resetsAt - w.etaAt >= early && pct >= (a.five_hour_early_from_pct || 0)) {
      once(`${base}:early`, '5-hour limit will run out early',
        `At ${Math.round(pct)}% now. Full at ${clock(w.etaAt)}, ${span(w.resetsAt - w.etaAt)} before the ${clock(w.resetsAt)} reset.`)
    }
  }

  for (const [id, t] of Object.entries(mem.fired)) if (now - t > KEEP_MS) delete mem.fired[id]
  if (out.length) state._dirty = true
  for (const n of out) send(n.title, n.body)
  return out
}
