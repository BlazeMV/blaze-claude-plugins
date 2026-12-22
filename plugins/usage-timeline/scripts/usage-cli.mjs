import { execFile } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { CACHE_DIR, PROJECTS_DIR } from './config.mjs'

const execFileP = promisify(execFile)

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const HOUR = 3600000
const DAY = 86400000
const SKEW = 10 * 60000

export const SAMPLER_DIR = path.join(CACHE_DIR, 'sampler')

const BIN_CANDIDATES = [
  process.env.USAGE_TIMELINE_CLAUDE_BIN,
  path.join(os.homedir(), '.local', 'bin', 'claude'),
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude',
].filter(Boolean)

export function claudeBin() {
  for (const p of BIN_CANDIDATES) {
    try { fs.accessSync(p, fs.constants.X_OK); return p } catch {}
  }
  // Last resort: let execFile search PATH. Under launchd that PATH is minimal,
  // so this usually only works when a human started the server.
  return 'claude'
}

function tzOffsetMs(ts, tz) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  })
  const p = {}
  for (const part of dtf.formatToParts(new Date(ts))) {
    if (part.type !== 'literal') p[part.type] = part.value
  }
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second)
  return asUTC - ts
}

function zonedToEpoch(y, mo, d, h, mi, tz) {
  let ts = Date.UTC(y, mo, d, h, mi)
  const wall = ts
  for (let i = 0; i < 3; i++) {
    const next = wall - tzOffsetMs(ts, tz)
    if (next === ts) break
    ts = next
  }
  return ts
}

function parseResetsAt(tail, now) {
  const m = /resets\s+([A-Za-z]{3})[a-z]*\s+(\d{1,2})\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b[^(]*\(([^)]+)\)/i.exec(tail)
  if (!m) return null
  const mo = MONTHS.indexOf(m[1].toLowerCase())
  if (mo < 0) return null
  const day = +m[2]
  let hour = +m[3] % 12
  if (m[5].toLowerCase() === 'pm') hour += 12
  const min = m[4] ? +m[4] : 0
  const tz = m[6].trim()

  // The line carries no year. Across a new-year boundary the nearest candidate
  // is the right one: no window here is longer than seven days.
  let best = null
  const y0 = new Date(now).getUTCFullYear()
  for (const y of [y0 - 1, y0, y0 + 1]) {
    let ts
    try { ts = zonedToEpoch(y, mo, day, hour, min, tz) } catch { return null }
    if (!Number.isFinite(ts)) continue
    if (best == null || Math.abs(ts - now) < Math.abs(best - now)) best = ts
  }
  return best
}

function keyFor(kind, qualifier) {
  if (kind === 'session') return { key: 'five_hour', label: '5-hour limit', span: 5 * HOUR }
  const q = (qualifier || '').trim().toLowerCase()
  if (!q || q === 'all models') return { key: 'seven_day', label: 'Weekly · all models', span: 7 * DAY }
  return {
    key: 'seven_day_' + q.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''),
    label: 'Weekly · ' + qualifier.trim(),
    span: 7 * DAY,
  }
}

export function parseUsageText(text, now = Date.now()) {
  const windows = []
  const problems = []
  for (const line of String(text).split('\n')) {
    const m = /^Current\s+(session|week)(?:\s*\(([^)]*)\))?\s*:\s*(\d+(?:\.\d+)?)%\s+used(.*)$/i.exec(line.trim())
    if (!m) continue
    const { key, label, span } = keyFor(m[1].toLowerCase(), m[2])
    const pct = parseFloat(m[3])
    const resetsAt = parseResetsAt(m[4], now)
    if (resetsAt == null) {
      // Was a problem: a window opens on its first message, so 0% has no reset to report.
      if (pct === 0 && !m[4].trim()) windows.push({ key, label, percentUsed: 0, resetsAt: null })
      else problems.push(`${key}: no reset time in "${line.trim().slice(0, 90)}"`)
      continue
    }
    // A wrong resetsAt is worse than no sample: calibration anchors on it and
    // the bad slope outlives the bad reading.
    if (resetsAt < now - SKEW || resetsAt > now + span + SKEW) {
      problems.push(`${key}: reset ${new Date(resetsAt).toISOString()} outside its ${span === 5 * HOUR ? '5h' : '7d'} window`)
      continue
    }
    windows.push({ key, label, percentUsed: pct, resetsAt })
  }
  if (!windows.length) {
    throw new Error(problems.length ? problems.join('; ') : 'no "Current …: N% used" lines in /usage output')
  }
  return { windows, problems }
}

const cut = (s, n = 120) => String(s).trim().slice(0, n)

export function parseUsageBreakdown(text) {
  const periods = []
  let cur = null
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    const head = /^Last\s+(\S+)\s*·\s*([\d,]+)\s+requests?\s*·\s*([\d,]+)\s+sessions?/i.exec(line)
    if (head) {
      cur = { period: cut(head[1], 12), requests: +head[2].replace(/,/g, ''), sessions: +head[3].replace(/,/g, ''), factors: [], top: [] }
      periods.push(cur)
      continue
    }
    if (!cur) continue
    if (!line) { cur = null; continue }
    const top = /^Top\s+([^:]+):\s*(.+)$/i.exec(line)
    if (top) {
      const items = top[2].split(/,\s+/).map(part => /^(.+?)\s+(\d+(?:\.\d+)?)%$/.exec(part.trim()))
        .filter(Boolean).slice(0, 12).map(m => ({ name: cut(m[1], 80), pct: +m[2] }))
      if (items.length && cur.top.length < 8) cur.top.push({ kind: cut(top[1], 24), items })
      continue
    }
    const factor = /^(\d+(?:\.\d+)?)%\s+(.+)$/.exec(line)
    if (factor && cur.factors.length < 12) {
      const [what, ...rest] = factor[2].split(' · ')
      cur.factors.push({ pct: +factor[1], text: cut(what), detail: cut(rest.join(' · ')) || null })
    }
  }
  return periods.length ? periods.slice(0, 4) : null
}

function transcriptPath(sessionId, cwd) {
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  return path.join(PROJECTS_DIR, slug, `${sessionId}.jsonl`)
}

function dropTranscript(sessionId, cwd) {
  if (!sessionId) return
  try { fs.unlinkSync(transcriptPath(sessionId, cwd)); return } catch {}
  // Slug rules are Claude Code's, not ours; fall back to a shallow search
  // rather than leaving a file behind every run.
  try {
    for (const dir of fs.readdirSync(PROJECTS_DIR)) {
      const p = path.join(PROJECTS_DIR, dir, `${sessionId}.jsonl`)
      if (fs.existsSync(p)) { fs.unlinkSync(p); return }
    }
  } catch {}
}

export async function sampleViaCli({ timeoutMs = 60000 } = {}) {
  fs.mkdirSync(SAMPLER_DIR, { recursive: true })
  const bin = claudeBin()
  let out
  try {
    const run = execFileP(bin, ['-p', '/usage', '--output-format', 'json'], {
      cwd: SAMPLER_DIR,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'usage-timeline-sampler' },
    })
    // Left open, claude waits 3s for piped input and warns on stderr.
    run.child.stdin?.end()
    out = (await run).stdout
  } catch (err) {
    const stderr = (err.stderr || '').toString().trim()
    const why = err.killed ? `no answer in ${Math.round(timeoutMs / 1000)}s`
      : typeof err.code === 'number' ? `exit ${err.code}` : err.message
    // Was stderr alone, where a warning hid whether it timed out or exited.
    throw new Error(`${bin} -p /usage failed: ${(stderr ? `${why}: ${stderr}` : why).slice(0, 200)}`)
  }

  let envelope
  try { envelope = JSON.parse(out) } catch { throw new Error('/usage did not return JSON') }
  dropTranscript(envelope.session_id, SAMPLER_DIR)
  if (envelope.is_error) throw new Error(`/usage reported an error: ${String(envelope.result || '').slice(0, 160)}`)
  if (envelope.local_command && envelope.local_command !== 'usage') {
    throw new Error(`expected the local /usage command, got "${envelope.local_command}"`)
  }

  const { windows, problems } = parseUsageText(envelope.result || '')
  return {
    body: { source: 'cli', plan: { status: 'ok', plan: null, windows }, breakdown: parseUsageBreakdown(envelope.result || '') },
    problems,
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  sampleViaCli().then(r => {
    console.log(JSON.stringify(r, null, 2))
  }).catch(err => {
    console.error(err.message)
    process.exit(1)
  })
}
