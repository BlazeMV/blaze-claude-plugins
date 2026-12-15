const TTL_MS = 60 * 60 * 1000
const MAX = 20

const log = []

export function recordError(scope, err) {
  const message = String(err?.message || err || 'unknown error').slice(0, 300)
  const last = log[log.length - 1]
  // A sampler that fails every 15 minutes would otherwise push everything
  // else out of a 20-entry log.
  if (last && last.scope === scope && last.message === message) {
    last.ts = Date.now()
    last.count++
    return
  }
  log.push({ ts: Date.now(), scope, message, count: 1 })
  if (log.length > MAX) log.splice(0, log.length - MAX)
  console.error(`[${scope}]`, message)
}

export function clearErrors(scope) {
  for (let i = log.length - 1; i >= 0; i--) if (log[i].scope === scope) log.splice(i, 1)
}

export function listErrors(now = Date.now()) {
  for (let i = log.length - 1; i >= 0; i--) if (now - log[i].ts > TTL_MS) log.splice(i, 1)
  return log.map(e => ({ ...e }))
}
