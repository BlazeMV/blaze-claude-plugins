import fs from 'fs'
import path from 'path'
import { PROJECTS_DIR } from './config.mjs'
import { tok, addTok, subTok, totalTok, dayKey, markSeen, tailMap, rememberUuid, slotBucket } from './store.mjs'

const MAX_LINE_BYTES = 16 * 1024 * 1024
const PROMPTS_PER_SESSION = 400
const PENDING_LIMIT = 40000
const PENDING_TTL_MS = 3600000

function* walk(dir) {
  let ents
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of ents) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) yield* walk(p)
    else if (e.isFile() && p.endsWith('.jsonl')) yield p
  }
}

function fileMeta(file) {
  const rel = path.relative(PROJECTS_DIR, file)
  const parts = rel.split(path.sep)
  const isSubagent = parts.includes('subagents')
  const slug = parts[0] || 'unknown'
  let session
  if (isSubagent) {
    const i = parts.indexOf('subagents')
    session = parts[i - 1]
  } else {
    session = path.basename(file, '.jsonl')
  }
  return { isSubagent, slug, session }
}

function pluck(line, needle) {
  const i = line.indexOf(needle)
  if (i < 0) return null
  const start = i + needle.length
  const end = line.indexOf('"', start)
  return end < 0 ? null : line.slice(start, end)
}

function projectName(row, slug) {
  const cwd = row?.cwd
  if (typeof cwd === 'string' && cwd) return cwd.replace(process.env.HOME || '', '~')
  return slug
}

function usageTok(u) {
  const t = tok()
  t.in = u.input_tokens || 0
  t.read = u.cache_read_input_tokens || 0
  t.out = u.output_tokens || 0
  if (u.cache_creation) {
    t.c5 = u.cache_creation.ephemeral_5m_input_tokens || 0
    t.c1 = u.cache_creation.ephemeral_1h_input_tokens || 0
  } else {
    t.c5 = u.cache_creation_input_tokens || 0
  }
  t.think = u.output_tokens_details?.thinking_tokens || 0
  t.ws = u.server_tool_use?.web_search_requests || 0
  t.wf = u.server_tool_use?.web_fetch_requests || 0
  return t
}

function dayBucket(state, day) {
  let d = state.days[day]
  if (!d) {
    d = state.days[day] = {
      tok: tok(), calls: 0, prompts: 0,
      agentCalls: 0, agentTok: tok(), unattributed: tok(),
      byModel: {}, byProject: {},
    }
  }
  return d
}

// A turn that starts work and spends quota, whoever typed it. task-notification
// and peer rows land in a turn that already exists and would double-count it.
const PROMPT_ORIGINS = new Set(['human', 'sdk', 'scheduled', 'host_synthetic'])

function promptOrigin(row) {
  const origin = row.origin?.kind || row.turnOrigin
  if (!origin) return row.isMeta || row.isCompactSummary || row.isSidechain ? null : 'human'
  return PROMPT_ORIGINS.has(origin) ? origin : null
}

const CLIENT_WRAPPERS = /<(system-reminder|artifact-view-context)\b[^>]*>[\s\S]*?<\/\1>|<!--[\s\S]*?-->|<\/?pasted_content\b[^>]*>/g
const QUOTED_LEAD = /^(?:>.*(?:\n|$)|[ \t]*\n)+/

function slashCommand(text) {
  // Built-ins (/model, /login) lead with command-name and start no turn.
  if (!text.startsWith('<command-message>')) return null
  const name = /<command-name>\s*(\/[^<\s]+)/.exec(text)
  if (!name) return null
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1].trim()
  return args ? `${name[1]} ${args}` : name[1]
}

function humanText(row) {
  if (!promptOrigin(row)) return null
  // An auto-compact restart carries the whole prior conversation as its text.
  // It spends tokens, but it is the loop resuming, not a new instruction.
  if (row.isCompactSummary || row.isSidechain) return null
  const c = row.message?.content
  let raw = ''
  let images = 0
  if (typeof c === 'string') raw = c
  else if (Array.isArray(c)) {
    // Was string-only: the desktop app sends every prompt as blocks, usually
    // a system-reminder ahead of the typed text, and all of those were dropped.
    const parts = []
    for (const b of c) {
      if (b?.type === 'tool_result') return null
      if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text)
      else if (b?.type === 'image') images++
    }
    raw = parts.join('\n')
  } else return null
  let text = raw.replace(CLIENT_WRAPPERS, '').trim()
  const command = slashCommand(text)
  if (command) return command
  if (text.startsWith('<') || text.startsWith('Caveat:') || text.startsWith('[Request interrupted')) return null
  text = text.replace(QUOTED_LEAD, '').trim() || text
  if (text) return text
  return images ? (images > 1 ? `[${images} images]` : '[image]') : null
}

function applyPrompt(state, row, meta, cfg) {
  const ts = Date.parse(row.timestamp || 0)
  if (!ts) return false
  const text = humanText(row)
  if (text == null) return false
  const sid = row.sessionId || meta.session
  const key = row.uuid || `${sid}:${row.promptId || ''}:${ts}`
  const day = dayKey(ts)
  if (!markSeen(state, `p:${key}`, day)) return true
  const p = {
    key, ts, session: sid,
    origin: promptOrigin(row) || 'human',
    project: projectName(row, meta.slug),
    text: text.slice(0, cfg.prompt_text_chars),
    calls: 0, agentCalls: 0, tok: tok(), agentTok: tok(), models: {}, lastTs: ts,
  }
  state.prompts.push(p)
  state._promptIndex.set(key, p)
  dayBucket(state, day).prompts++
  const s = state.sessions[sid] || (state.sessions[sid] = { tail: [], lastTs: 0 })
  if (!s.prompts) s.prompts = []
  let at = s.prompts.length
  while (at > 0 && s.prompts[at - 1][0] > ts) at--
  s.prompts.splice(at, 0, [ts, key])
  if (s.prompts.length > PROMPTS_PER_SESSION) s.prompts.splice(0, s.prompts.length - PROMPTS_PER_SESSION)
  s.lastTs = Math.max(s.lastTs || 0, ts)
  rememberUuid(state, sid, row.uuid, key)
  return true
}

function promptKeyBefore(state, sid, ts) {
  const list = state.sessions[sid]?.prompts
  if (!list || !list.length) return null
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i][0] <= ts) return list[i][1]
  }
  return null
}

function applyAssistant(state, row, meta) {
  const u = row.message?.usage
  if (!u) return
  const ts = Date.parse(row.timestamp || 0)
  if (!ts) return
  const id = row.message?.id || row.requestId || row.uuid
  if (!id) return
  const day = dayKey(ts)
  if (!markSeen(state, id, day)) return

  const t = usageTok(u)
  const sid = row.sessionId || meta.session
  const project = projectName(row, meta.slug)
  const model = row.message?.model || row.requestedModel || 'unknown'
  const isAgent = meta.isSubagent || row.isSidechain === true || !!row.agentId

  const d = dayBucket(state, day)
  addTok(d.tok, t)
  d.calls++
  addTok(d.byModel[model] || (d.byModel[model] = tok()), t)
  addTok(d.byProject[project] || (d.byProject[project] = tok()), t)
  if (isAgent) { d.agentCalls++; addTok(d.agentTok, t) }

  const sl = slotBucket(state, ts)
  addTok(sl.tok, t)
  sl.calls++
  if (!sl.t0 || ts < sl.t0) sl.t0 = ts
  if (ts > sl.t1) sl.t1 = ts
  addTok(sl.byModel[model] || (sl.byModel[model] = tok()), t)

  const s = state.sessions[sid] || (state.sessions[sid] = { tail: [], lastTs: 0 })
  s.lastTs = Math.max(s.lastTs || 0, ts)

  const resolved = attribute(state, { sid, ts, t, model, isAgent, parentUuid: row.parentUuid, uuid: row.uuid, day })
  if (!resolved) {
    addTok(d.unattributed, t)
    state._pending.push({ sid, ts, t, model, isAgent, parentUuid: row.parentUuid, uuid: row.uuid, day, queuedAt: Date.now() })
    if (state._pending.length > PENDING_LIMIT) state._pending.splice(0, state._pending.length - PENDING_LIMIT)
  }
}

function attribute(state, ev) {
  let key = null
  if (ev.isAgent) {
    key = promptKeyBefore(state, ev.sid, ev.ts)
  } else {
    const m = tailMap(state, ev.sid)
    key = (ev.parentUuid && m.get(ev.parentUuid)) || null
    if (!key) key = promptKeyBefore(state, ev.sid, ev.ts)
    if (key) rememberUuid(state, ev.sid, ev.uuid, key)
  }
  const p = key ? state._promptIndex.get(key) : null
  if (!p) return false
  addTok(p.tok, ev.t)
  p.calls++
  if (ev.ts > (p.lastTs || 0)) p.lastTs = ev.ts
  p.models[ev.model] = (p.models[ev.model] || 0) + totalTok(ev.t)
  if (ev.isAgent) { p.agentCalls++; addTok(p.agentTok, ev.t) }
  return true
}

function retryPending(state) {
  if (!state._pending.length) return 0
  const stale = Date.now() - PENDING_TTL_MS
  const keep = []
  let fixed = 0
  for (const ev of state._pending) {
    if (attribute(state, ev)) {
      subTok(dayBucket(state, ev.day).unattributed, ev.t)
      fixed++
      continue
    }
    if (ev.queuedAt >= stale) keep.push(ev)
  }
  state._pending = keep
  return fixed
}

function linkChain(state, meta, uuid, parent) {
  if (meta.isSubagent || !uuid || !parent) return
  const key = tailMap(state, meta.session).get(parent)
  // A plucked uuid is a slice of its whole read chunk; the copy lets the chunk go.
  if (key) rememberUuid(state, meta.session, Buffer.from(uuid).toString(), key)
}

function applyLines(state, lines, meta, cfg) {
  for (const line of lines) {
    if (!line) continue
    const hasAssistant = line.includes('"type":"assistant"')
    const hasUser = !hasAssistant && line.includes('"type":"user"')
    if (hasAssistant || hasUser) {
      const maybeHuman = line.includes('"turnOrigin":"human"') ||
        line.includes('"turnOrigin":"sdk"') || line.includes('"turnOrigin":"scheduled"') ||
        (line.includes('"userType":"external"') && !line.includes('"tool_result"') &&
         !line.includes('"isMeta":true') && !line.includes('"isSidechain":true'))
      if (line.includes('"role":"assistant"') || maybeHuman) {
        let row = null
        try { row = JSON.parse(line) } catch {}
        if (row?.type === 'assistant') {
          applyAssistant(state, row, meta)
          continue
        }
        if (row?.type === 'user') {
          const created = applyPrompt(state, row, meta, cfg)
          if (!created) linkChain(state, meta, row.uuid, row.parentUuid)
          continue
        }
      }
    }
    linkChain(state, meta, pluck(line, '"uuid":"'), pluck(line, '"parentUuid":"'))
  }
}

function readRegion(fd, start, len) {
  const buf = Buffer.allocUnsafe(len)
  let read = 0
  while (read < len) {
    const n = fs.readSync(fd, buf, read, len - read, start + read)
    if (n <= 0) break
    read += n
  }
  return buf.subarray(0, read)
}

function scanFile(state, file, meta, entry, budget, cfg) {
  let fd
  try { fd = fs.openSync(file, 'r') } catch { return null }
  try {
    const st = fs.fstatSync(fd)
    let offset = entry ? entry.offset : 0
    if (entry && (st.ino !== entry.ino || st.size < entry.size)) offset = 0
    const remaining = st.size - offset
    if (remaining <= 0) {
      return { entry: { ino: st.ino, size: st.size, offset, mtimeMs: st.mtimeMs }, bytes: 0, pending: 0 }
    }
    let want = Math.min(remaining, Math.max(budget, 1024 * 1024))
    let chunk = readRegion(fd, offset, want)
    let nl = chunk.lastIndexOf(10)
    while (nl < 0 && want < remaining && want < MAX_LINE_BYTES) {
      want = Math.min(remaining, want * 4)
      chunk = readRegion(fd, offset, want)
      nl = chunk.lastIndexOf(10)
    }
    if (nl < 0) {
      const skip = want >= MAX_LINE_BYTES ? want : remaining
      return {
        entry: { ino: st.ino, size: st.size, offset: offset + skip, mtimeMs: st.mtimeMs },
        bytes: skip, pending: Math.max(0, remaining - skip),
      }
    }
    const text = chunk.subarray(0, nl).toString('utf8')
    applyLines(state, text.split('\n'), meta, cfg)
    const consumed = nl + 1
    return {
      entry: { ino: st.ino, size: st.size, offset: offset + consumed, mtimeMs: st.mtimeMs },
      bytes: consumed, pending: Math.max(0, remaining - consumed),
    }
  } catch {
    return null
  } finally {
    try { fs.closeSync(fd) } catch {}
  }
}

export function scanPass(state, cfg) {
  const cutoff = Date.now() - cfg.retention_days * 86400000
  let budget = cfg.scan_bytes_per_pass
  let bytes = 0
  let pending = 0
  let files = 0

  const candidates = []
  for (const file of walk(PROJECTS_DIR)) {
    let st
    try { st = fs.statSync(file) } catch { continue }
    const entry = state.files[file]
    if (st.mtimeMs < cutoff) {
      if (!entry) state.files[file] = { ino: st.ino, size: st.size, offset: st.size, mtimeMs: st.mtimeMs }
      continue
    }
    if (entry && entry.offset >= st.size && entry.ino === st.ino) continue
    candidates.push({ file, mtimeMs: st.mtimeMs })
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)

  for (const c of candidates) {
    if (budget <= 0) {
      const e = state.files[c.file]
      try { pending += Math.max(0, fs.statSync(c.file).size - (e?.offset || 0)) } catch {}
      continue
    }
    const meta = fileMeta(c.file)
    const res = scanFile(state, c.file, meta, state.files[c.file], budget, cfg)
    if (!res) continue
    state.files[c.file] = res.entry
    budget -= res.bytes
    bytes += res.bytes
    pending += res.pending
    if (res.bytes) files++
  }

  const fixed = retryPending(state)
  if (bytes || fixed) {
    state._dirty = true
    state.stats.bytesIndexed += bytes
    if (!state.stats.firstIndexedAt) state.stats.firstIndexedAt = Date.now()
  }
  return { bytes, pending, files, deferred: state._pending.length, changed: !!(bytes || fixed) }
}
