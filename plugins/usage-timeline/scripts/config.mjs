import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'

export const CONFIG_PATH = path.join(os.homedir(), '.claude', 'usage-timeline.json')
export const CACHE_DIR = process.env.USAGE_TIMELINE_CACHE_DIR || path.join(os.homedir(), '.cache', 'usage-timeline')
export const STORE_PATH = path.join(CACHE_DIR, 'store.json')
export const SEEN_PATH = path.join(CACHE_DIR, 'seen.tsv')
export const PID_FILE = path.join(CACHE_DIR, 'server.pid')
export const TOKEN_PATH = path.join(CACHE_DIR, 'token')
export const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects')

const DEFAULTS = {
  port: 7373,
  refresh_ms: 2000,
  retention_days: 30,
  auto_sample_minutes: 15,
  scan_bytes_per_pass: 48 * 1024 * 1024,
  prompt_text_chars: 200,
}

const LEGACY_KEYS = ['source', 'downstream_statusline']

export function readConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
    for (const k of LEGACY_KEYS) delete raw[k]
    return { ...DEFAULTS, ...raw }
  } catch {
    return { ...DEFAULTS }
  }
}

export function writeConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true })
  const out = { ...DEFAULTS, ...cfg }
  for (const k of LEGACY_KEYS) delete out[k]
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(out, null, 2))
}

export function ensureCacheDir() {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
}

export function ensureToken() {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
  try {
    const existing = fs.readFileSync(TOKEN_PATH, 'utf8').trim()
    if (existing) return existing
  } catch {}
  const token = crypto.randomBytes(24).toString('hex')
  fs.writeFileSync(TOKEN_PATH, token + '\n', { mode: 0o600 })
  try { fs.chmodSync(TOKEN_PATH, 0o600) } catch {}
  return token
}

export function ensureConfig() {
  let raw = null
  try { raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) } catch {}
  if (!raw) { writeConfig({}); return { migrated: false } }
  const migrated = LEGACY_KEYS.some(k => k in raw)
  if (migrated) writeConfig(raw)
  return { migrated }
}
