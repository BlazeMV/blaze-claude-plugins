import fs from 'fs'
import path from 'path'
import { STORE_PATH, SEEN_PATH, CACHE_DIR } from './config.mjs'

export const STORE_VERSION = 8
export const TAIL_LIMIT = 600
export const SLOT_MS = 600000
const QUOTA_RETENTION_DAYS = 42
const SAMPLE_FULL_MS = 2 * 86400000
const SAMPLE_THIN_MS = 30 * 60000
const MAX_SAMPLES = 8000

export function tok() {
  return { in: 0, c5: 0, c1: 0, read: 0, out: 0, think: 0, ws: 0, wf: 0 }
}

export function addTok(a, b) {
  a.in += b.in; a.c5 += b.c5; a.c1 += b.c1; a.read += b.read
  a.out += b.out; a.think += b.think; a.ws += b.ws; a.wf += b.wf
  return a
}

export function subTok(a, b) {
  a.in -= b.in; a.c5 -= b.c5; a.c1 -= b.c1; a.read -= b.read
  a.out -= b.out; a.think -= b.think; a.ws -= b.ws; a.wf -= b.wf
  return a
}

export function totalTok(t) {
  return t.in + t.c5 + t.c1 + t.read + t.out
}

export function slotKey(ts) {
  return Math.floor(ts / SLOT_MS)
}

// Every assistant message lands in a slot, attributed or not, so a window can
// be summed exactly instead of inferred from the prompts it could match.
export function slotBucket(state, ts) {
  const k = slotKey(ts)
  return state.slots[k] || (state.slots[k] = { tok: tok(), byModel: {}, calls: 0, t0: 0, t1: 0 })
}

export function dayKey(ts) {
  const d = new Date(ts)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

export function emptyState() {
  return {
    version: STORE_VERSION,
    files: {},
    days: {},
    slots: {},
    prompts: [],
    sessions: {},
    quota: { samples: [] },
    alerts: { fired: {}, open: null },
    stats: { bytesIndexed: 0, firstIndexedAt: null },
  }
}

function emptyRuntime(state) {
  state._seen = new Map()
  state._pendingSeen = []
  state._promptIndex = new Map()
  state._tailMaps = new Map()
  state._pending = []
  state._dirty = false
  for (const p of state.prompts) state._promptIndex.set(p.key, p)
  return state
}

export function loadStore() {
  let state
  let rebuilt = false
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'))
    if (raw.version === STORE_VERSION) state = raw
    else {
      // A rebuild re-reads the transcripts, but quota samples are only ever
      // handed to us by the usage tool and cannot be recovered.
      state = emptyState()
      if (raw.quota?.samples?.length) state.quota = raw.quota
      if (raw.alerts) state.alerts = raw.alerts
      rebuilt = true
    }
  } catch {
    state = emptyState()
    rebuilt = true
  }
  emptyRuntime(state)
  // The dedupe set has to go with the store: kept, it would mark every message
  // of the last 30 days as already indexed and the rebuild would skip them.
  if (rebuilt) {
    try { fs.unlinkSync(SEEN_PATH) } catch {}
    return state
  }
  try {
    const text = fs.readFileSync(SEEN_PATH, 'utf8')
    for (const line of text.split('\n')) {
      if (!line) continue
      const tab = line.indexOf('\t')
      if (tab < 0) continue
      state._seen.set(line.slice(tab + 1), line.slice(0, tab))
    }
  } catch {}
  return state
}

export function markSeen(state, id, day) {
  if (state._seen.has(id)) return false
  state._seen.set(id, day)
  state._pendingSeen.push(`${day}\t${id}`)
  return true
}

export function tailMap(state, sid) {
  let m = state._tailMaps.get(sid)
  if (!m) {
    m = new Map()
    const s = state.sessions[sid]
    if (s) for (const [uuid, key] of s.tail) m.set(uuid, key)
    state._tailMaps.set(sid, m)
  }
  return m
}

export function rememberUuid(state, sid, uuid, promptKey) {
  if (!uuid || !promptKey) return
  const s = state.sessions[sid] || (state.sessions[sid] = { tail: [], lastTs: 0 })
  s.tail.push([uuid, promptKey])
  if (s.tail.length > TAIL_LIMIT) s.tail.splice(0, s.tail.length - TAIL_LIMIT)
  const m = tailMap(state, sid)
  m.set(uuid, promptKey)
  if (m.size > TAIL_LIMIT * 2) state._tailMaps.delete(sid)
}

function thinSamples(samples, now) {
  const fullFrom = now - SAMPLE_FULL_MS
  const out = []
  let bucket = null
  for (const s of samples) {
    const b = s.t < fullFrom ? Math.floor(s.t / SAMPLE_THIN_MS) : null
    if (b !== null && b === bucket) out[out.length - 1] = s
    else out.push(s)
    bucket = b
  }
  return out.slice(-MAX_SAMPLES)
}

export function pruneStore(state, retentionDays) {
  const now = Date.now()
  const cutoffTs = now - retentionDays * 86400000
  // Was retentionDays for slots and samples too: a weekly baseline needs four
  // closed windows plus the open one, and 30 days never holds five.
  const quotaCutoff = now - Math.max(retentionDays, QUOTA_RETENTION_DAYS) * 86400000
  const cutoffDay = dayKey(cutoffTs)
  for (const day of Object.keys(state.days)) {
    if (day < cutoffDay) delete state.days[day]
  }
  const cutoffSlot = slotKey(quotaCutoff)
  for (const k of Object.keys(state.slots)) {
    if (Number(k) < cutoffSlot) delete state.slots[k]
  }
  const keptPrompts = state.prompts.filter(p => p.ts >= cutoffTs)
  if (keptPrompts.length !== state.prompts.length) {
    state.prompts = keptPrompts
    state._promptIndex = new Map(keptPrompts.map(p => [p.key, p]))
  }
  const liveSessions = new Set(keptPrompts.map(p => p.session))
  for (const sid of Object.keys(state.sessions)) {
    const s = state.sessions[sid]
    if (!liveSessions.has(sid) && (s.lastTs || 0) < cutoffTs) {
      delete state.sessions[sid]
      state._tailMaps.delete(sid)
    }
  }
  const files = {}
  for (const [f, e] of Object.entries(state.files)) {
    if (e.mtimeMs >= cutoffTs) files[f] = e
  }
  state.files = files
  state.quota.samples = thinSamples(state.quota.samples.filter(s => s.t >= quotaCutoff), now)

  let droppedSeen = 0
  for (const [id, day] of state._seen) {
    if (day < cutoffDay) { state._seen.delete(id); droppedSeen++ }
  }
  if (droppedSeen) rewriteSeen(state)
}

function rewriteSeen(state) {
  const lines = []
  for (const [id, day] of state._seen) lines.push(`${day}\t${id}`)
  const tmp = `${SEEN_PATH}.tmp`
  fs.writeFileSync(tmp, lines.length ? lines.join('\n') + '\n' : '')
  fs.renameSync(tmp, SEEN_PATH)
  state._pendingSeen = []
}

export function saveStore(state) {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
  const out = {
    version: STORE_VERSION,
    files: state.files,
    days: state.days,
    slots: state.slots,
    prompts: state.prompts,
    sessions: state.sessions,
    quota: state.quota,
    alerts: state.alerts,
    stats: state.stats,
  }
  const tmp = `${STORE_PATH}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(out))
  fs.renameSync(tmp, STORE_PATH)
  if (state._pendingSeen.length) {
    fs.appendFileSync(SEEN_PATH, state._pendingSeen.join('\n') + '\n')
    state._pendingSeen = []
  }
  state._dirty = false
}

export function addQuotaSample(state, sample) {
  state.quota.samples.push(sample)
  state.quota.samples = state.quota.samples.slice(-MAX_SAMPLES)
  state._dirty = true
}

export function storeSizeOnDisk() {
  try { return fs.statSync(STORE_PATH).size } catch { return 0 }
}

export const paths = { STORE_PATH, SEEN_PATH, CACHE_DIR, join: path.join }
