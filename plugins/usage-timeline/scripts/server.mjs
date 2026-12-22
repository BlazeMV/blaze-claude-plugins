#!/usr/bin/env node
import fs from 'fs'
import http from 'http'
import path from 'path'
import { fileURLToPath } from 'url'
import { buildSnapshot, promptsInRange } from './analyze.mjs'
import { scanPass } from './scan.mjs'
import { loadStore, saveStore, pruneStore, addQuotaSample } from './store.mjs'
import crypto from 'crypto'
import { readConfig, ensureCacheDir, ensureConfig, ensureToken, PID_FILE, CONFIG_PATH, TOKEN_PATH } from './config.mjs'
import { recordError, clearErrors, listErrors } from './errors.mjs'
import { sampleViaCli, claudeBin } from './usage-cli.mjs'
import { checkAlerts } from './alerts.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.join(__dirname, '..', 'web')
const SAVE_EVERY_MS = 15000
const PRUNE_EVERY_MS = 3600000
const MAX_BODY = 256 * 1024

ensureCacheDir()
const { migrated } = ensureConfig()
const cfg = readConfig()
const PORT = parseInt(process.env.PORT || cfg.port || 7373, 10)
const REFRESH_MS = cfg.refresh_ms || 2000
const AUTO_SAMPLE_MS = Math.max(0, (cfg.auto_sample_minutes ?? 15)) * 60000

const TOKEN = ensureToken()
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`])
const ALLOWED_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`, `http://[::1]:${PORT}`])

function sameOrigin(req) {
  if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) return false
  const origin = req.headers.origin
  if (origin && !ALLOWED_ORIGINS.has(origin.toLowerCase())) return false
  return true
}

function tokenOk(req) {
  const given = req.headers['x-timeline-token']
  if (typeof given !== 'string' || given.length !== TOKEN.length) return false
  try {
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN))
  } catch {
    return false
  }
}

const state = loadStore()
pruneStore(state, cfg.retention_days)

fs.writeFileSync(PID_FILE, String(process.pid))

const clients = new Set()
let lastJson = null
let lastScan = {}
let lastSave = 0
let lastPrune = Date.now()
let lastTick = 0
let lastPush = 0
let pushedErrors = ''

const IDLE_TICK_MS = 15000
const DRIFT_PUSH_MS = 15000

function tick(force = false) {
  const now = Date.now()
  // Was every refresh regardless: the transcript walk is most of a tick, and with no page open nothing reads it.
  if (!force && !clients.size && now - lastTick < IDLE_TICK_MS) return
  lastTick = now
  try {
    lastScan = scanPass(state, cfg)
  } catch (err) {
    recordError('scan', err)
  }
  const errors = JSON.stringify(listErrors(now))
  // Was pushed every tick: generatedAt made each snapshot differ, so the equality check never held.
  const stale = force || lastScan.changed || lastScan.pending > 0 || errors !== pushedErrors || now - lastPush >= DRIFT_PUSH_MS
  if (stale) {
    try {
      const snap = buildSnapshot(state, cfg, lastScan)
      sampleOnReopen(snap)
      try { checkAlerts(state, snap, cfg, now) } catch (err) { recordError('alert', err) }
      lastJson = JSON.stringify(snap)
      lastPush = now
      pushedErrors = errors
      for (const res of clients) {
        try { res.write(`data: ${lastJson}\n\n`) } catch {}
      }
    } catch (err) {
      recordError('snapshot', err)
    }
  }
  if (state._dirty && now - lastSave > SAVE_EVERY_MS) {
    try { saveStore(state); lastSave = now } catch (err) { recordError('save', err) }
  }
  if (now - lastPrune > PRUNE_EVERY_MS) {
    lastPrune = now
    try { pruneStore(state, cfg.retention_days) } catch (err) { recordError('prune', err) }
  }
}

let sampling = false
async function autoSample() {
  if (sampling) return
  sampling = true
  try {
    const { body, problems } = await sampleViaCli()
    const sample = normalizeSample(body)
    if (!sample) throw new Error('parsed /usage output held no usable windows')
    addQuotaSample(state, sample)
    if (body.breakdown) state.quota.breakdown = { t: sample.t, periods: body.breakdown }
    saveStore(state)
    lastSave = Date.now()
    tick(true)
    clearErrors('sample')
    // A partial parse still anchors the windows it understood; the ones it
    // dropped are what the log is for.
    if (problems.length) recordError('sample', problems.join('; '))
  } catch (err) {
    recordError('sample', err)
  } finally {
    sampling = false
  }
}

const BOOT_AT = Date.now()
let reopenSampled = null
function sampleOnReopen(snap) {
  if (AUTO_SAMPLE_MS <= 0 || snap.indexing.backfilling || Date.now() - BOOT_AT < 20000) return
  const w = snap.quota?.windows.find(w => w.rolled)
  if (!w) return
  // Once per opened window: a sampler that keeps failing must not respawn every tick.
  const id = `${w.key}:${w.windowStart}`
  if (id === reopenSampled) return
  reopenSampled = id
  autoSample()
}

function windowKey(label) {
  const l = String(label || '').toLowerCase()
  if (l.includes('5-hour') || l.includes('5 hour')) return 'five_hour'
  if (l.includes('all models')) return 'seven_day'
  if (l.startsWith('weekly')) return 'seven_day_' + l.replace(/^weekly[^a-z0-9]*/i, '').replace(/[^a-z0-9]+/g, '_')
  return l.replace(/[^a-z0-9]+/g, '_') || 'unknown'
}

const str = (v, max = 60) => (typeof v === 'string' ? v.slice(0, max) : null)

function normalizeSample(body) {
  const t = Date.now()
  const plan = body?.plan
  if (plan?.windows?.length) {
    return {
      t,
      source: str(body.source, 32) || 'get_usage',
      plan: str(plan.plan, 32),
      windows: plan.windows.map(w => ({
        key: str(w.key, 48) || windowKey(w.label),
        label: str(w.label) || str(w.key) || 'limit',
        pct: typeof w.percentUsed === 'number' ? w.percentUsed : (typeof w.pct === 'number' ? w.pct : null),
        resetsAt: w.resetsAt ? (typeof w.resetsAt === 'number' ? w.resetsAt : Date.parse(w.resetsAt)) : null,
      })).filter(w => w.pct != null),
      credits: plan.extraUsage ? {
        enabled: !!plan.extraUsage.enabled,
        pct: plan.extraUsage.percentUsed ?? null,
        spent: str(plan.extraUsage.spent, 24),
        limit: str(plan.extraUsage.monthlyLimit, 24),
        currency: str(plan.extraUsage.currency, 8),
      } : null,
    }
  }
  const rl = body?.rate_limits
  if (rl) {
    const windows = []
    for (const [key, v] of Object.entries(rl)) {
      if (!v || typeof v.used_percentage !== 'number') continue
      windows.push({
        key: str(key, 48),
        label: key === 'five_hour' ? '5-hour limit' : key === 'seven_day' ? 'Weekly · all models' : key,
        pct: v.used_percentage,
        resetsAt: v.resets_at ? v.resets_at * 1000 : null,
      })
    }
    if (windows.length) return { t, source: str(body.source, 32) || 'statusline', plan: null, windows, credits: null }
  }
  return null
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)

  if (!sameOrigin(req)) {
    res.writeHead(403, { 'content-type': 'text/plain' })
    res.end('forbidden: reach this dashboard as localhost:' + PORT)
    return
  }

  if (req.method === 'POST' && url.pathname === '/ingest') {
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      res.writeHead(415, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'content-type must be application/json' }))
      return
    }
    if (!tokenOk(req)) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: `missing or bad x-timeline-token header (token file: ${TOKEN_PATH})` }))
      return
    }
    try {
      const raw = await readBody(req)
      const sample = normalizeSample(JSON.parse(raw))
      if (!sample) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'no recognizable quota windows in body' }))
        return
      }
      addQuotaSample(state, sample)
      saveStore(state)
      lastSave = Date.now()
      tick(true)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, windows: sample.windows.length, sampledAt: sample.t }))
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: err.message }))
    }
    return
  }

  if (url.pathname === '/') {
    fs.readFile(path.join(WEB_DIR, 'index.html'), (err, body) => {
      if (err) { res.writeHead(500); res.end('index.html missing'); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
    })
    return
  }

  if (url.pathname === '/data') {
    if (Date.now() - lastPush >= REFRESH_MS) tick(true)
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(lastJson || '{}')
    return
  }

  if (url.pathname === '/prompts') {
    const from = Number(url.searchParams.get('from'))
    const to = Number(url.searchParams.get('to'))
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'from and to must be epoch ms with to after from' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(promptsInRange(state, from, to)))
    return
  }

  if (url.pathname === '/stream') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    clients.add(res)
    if (Date.now() - lastPush >= REFRESH_MS) tick(true)
    else res.write(`data: ${lastJson}\n\n`)
    const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 25000)
    req.on('close', () => { clearInterval(ping); clients.delete(res) })
    return
  }

  res.writeHead(404); res.end('not found')
})

tick(true)
setInterval(() => tick(), REFRESH_MS)

if (AUTO_SAMPLE_MS > 0) {
  // Not at boot: a cold start is already reading transcripts, and spawning a
  // second Claude Code on top of that is what the user feels.
  setTimeout(autoSample, 20000).unref()
  setInterval(autoSample, AUTO_SAMPLE_MS).unref()
}

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`port ${PORT} is already in use — another usage-timeline server is probably running`)
    process.exit(1)
  }
  recordError('server', err)
  process.exit(1)
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`usage-timeline: http://localhost:${PORT}`)
  console.log(`config: ${CONFIG_PATH} (refresh_ms=${REFRESH_MS}, retention_days=${cfg.retention_days})`)
  console.log(AUTO_SAMPLE_MS > 0
    ? `auto-sampling quota every ${AUTO_SAMPLE_MS / 60000} min via ${claudeBin()} -p /usage (free: no model turn)`
    : 'auto-sampling off (auto_sample_minutes=0) — run /usage-timeline:sample by hand')
  console.log(`limit alerts ${cfg.alerts.enabled ? 'on' : 'off (alerts.enabled in the config)'}`)
  if (migrated) console.log('config: dropped legacy statusLine keys')
  if (lastScan.pending) console.log(`backfilling transcripts: ${(lastScan.pending / 1048576).toFixed(0)} MB to go`)
})

function shutdown() {
  try { if (state._dirty) saveStore(state) } catch {}
  try {
    if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_FILE)
  } catch {}
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 500).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
