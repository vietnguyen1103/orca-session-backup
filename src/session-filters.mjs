// Pure helpers shared by the worker and the panel: filtering, sorting, paging, relative times,
// resume commands and the bulk-delete selection. No Node.js or Orca imports.
export const PAGE_SIZE = 50
export const SESSION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DAY_MS = 86400000

const time = iso => { const value = typeof iso === 'string' ? Date.parse(iso) : NaN; return Number.isFinite(value) ? value : null }

// Local midnight of a `YYYY-MM-DD` day, or null when it is not a real calendar day.
export function parseDay(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text || '').trim())
  if (!match) return null
  const [year, month, day] = match.slice(1).map(Number)
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date.getTime() : null
}

// `{ start, end }` in ms (end exclusive) for a date filter, or `{ error }`.
export function dateBounds({ range = 'all', from = '', to = '', now = Date.now() } = {}) {
  if (range === 'today') { const d = new Date(now); return { start: new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), end: Infinity } }
  if (range === '7d') return { start: now - 7 * DAY_MS, end: Infinity }
  if (range === '30d') return { start: now - 30 * DAY_MS, end: Infinity }
  if (range === 'custom') {
    const start = from ? parseDay(from) : -Infinity, toDay = to ? parseDay(to) : Infinity
    if (start === null || toDay === null) return { error: 'Enter dates as YYYY-MM-DD.' }
    const end = toDay === Infinity ? Infinity : new Date(new Date(toDay).getFullYear(), new Date(toDay).getMonth(), new Date(toDay).getDate() + 1).getTime()
    if (end <= start) return { error: 'The start date is after the end date.' }
    return { start, end }
  }
  return { start: -Infinity, end: Infinity }
}

// Rows matching every filter, newest `lastAt` first. Empty machine or source lists mean all.
export function filterSessions(rows, { machines = [], sources = [], range = 'all', from = '', to = '', text = '', hideSubagents = true, now = Date.now() } = {}) {
  const bounds = dateBounds({ range, from, to, now })
  if (bounds.error) return { rows: [], error: bounds.error }
  const query = String(text || '').trim().toLowerCase()
  const dated = range !== 'all' && range !== ''
  const result = rows.filter(row => {
    if (machines.length && !machines.includes(row.machine)) return false
    if (sources.length && !sources.includes(row.source)) return false
    if (hideSubagents && row.isSubagent) return false
    if (query && !`${row.title || ''}\n${row.project || ''}`.toLowerCase().includes(query)) return false
    if (dated) {
      const last = time(row.lastAt)
      if (last === null || last < bounds.start || last >= bounds.end) return false
    }
    return true
  })
  return { rows: result.sort((a, b) => (time(b.lastAt) ?? -Infinity) - (time(a.lastAt) ?? -Infinity)) }
}

export function paginate(rows, page = 0, size = PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(rows.length / size))
  const current = Math.min(Math.max(0, Math.floor(Number(page) || 0)), pages - 1)
  return { rows: rows.slice(current * size, current * size + size), page: current, pages, total: rows.length }
}

export function relativeTime(iso, now = Date.now()) {
  const value = time(iso)
  if (value === null) return 'unknown time'
  const seconds = Math.round((now - value) / 1000)
  if (seconds < 45) return 'just now'
  const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'} ago`
  if (seconds < 3600) return plural(Math.max(1, Math.round(seconds / 60)), 'minute')
  if (seconds < 86400) return plural(Math.round(seconds / 3600), 'hour')
  const days = Math.round(seconds / 86400)
  if (days === 1) return 'yesterday'
  if (days < 45) return plural(days, 'day')
  if (days < 365) return plural(Math.round(days / 30), 'month')
  return plural(Math.round(days / 365), 'year')
}

export const shellQuote = value => `'${String(value).replace(/'/g, "'\\''")}'`

// The command that continues a session, or null when its ID is not a session UUID. Subagent rows
// resume their parent session. `cd` into the project is added when that folder exists here.
export function resumeCommand(row, { pathExists = () => false } = {}) {
  const id = row?.parentId || row?.sessionId
  if (typeof id !== 'string' || !SESSION_UUID_PATTERN.test(id)) return null
  const command = row.source === 'codex' ? `codex resume ${id}` : `claude --resume ${id}`
  return row.project && pathExists(row.project) ? `cd ${shellQuote(row.project)} && ${command}` : command
}

// `now` minus a number of calendar months.
export function monthsBefore(now, months) {
  const date = new Date(now)
  const day = date.getDate()
  date.setDate(1)
  date.setMonth(date.getMonth() - months)
  date.setDate(Math.min(day, new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()))
  return date.getTime()
}

// Sessions whose most recent activity on any machine (and in this machine's local copy) is older
// than `months` calendar months. A session exactly at the boundary is kept, and rows without a
// valid time are never selected. A session's subagents count toward its activity and are deleted
// with it. Machine and source filters narrow which sessions are candidates.
export function previewOldSessions(rows, { months = 2, machines = [], sources = [], now = Date.now(), localLastAt = {} } = {}) {
  months = Number(months)
  if (!Number.isInteger(months) || months < 1 || months > 120) return { error: 'Enter a whole number of months from 1 to 120.', sessions: [], hashes: [], count: 0, totalSize: 0 }
  const cutoff = monthsBefore(now, months)
  const sessionKey = row => `${row.source}\0${row.parentId || row.sessionId}`
  // A copy without a valid time makes the whole session's age unknown, so it is kept.
  const latest = new Map(), unknown = new Set()
  for (const row of rows) {
    const key = sessionKey(row)
    if (time(row.lastAt) === null) unknown.add(key)
    const value = Math.max(time(row.lastAt) ?? -Infinity, Number(localLastAt[row.hash]) || -Infinity)
    latest.set(key, Math.max(latest.get(key) ?? -Infinity, value))
  }
  const sessions = rows.filter(row => !row.isSubagent && !unknown.has(sessionKey(row)) &&
    (!machines.length || machines.includes(row.machine)) && (!sources.length || sources.includes(row.source)) &&
    latest.get(sessionKey(row)) < cutoff)
    .sort((a, b) => time(a.lastAt) - time(b.lastAt))
    .map(row => ({ machine: row.machine, source: row.source, title: row.title, lastAt: row.lastAt, hash: row.hash, size: row.size }))
  const hashes = [...new Set(sessions.map(session => session.hash))].sort()
  return { sessions, hashes, count: hashes.length, totalSize: sessions.reduce((sum, session) => sum + (session.size || 0), 0), cutoff: new Date(cutoff).toISOString() }
}

export function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '?'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const sameSet = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n')

// Why a confirmed bulk delete must be refused, or null. The typed count and the exact previewed
// sessions (and, with local deletion, the exact local files) must match a fresh preview.
export function bulkDeleteRefusal(fresh, { typedCount, hashes, localToo = false, localPaths = [] }) {
  if (Number(typedCount) !== fresh.count || String(typedCount).trim() !== String(fresh.count)) return `Type ${fresh.count} to confirm.`
  if (!sameSet(fresh.hashes, hashes)) return 'The list of sessions changed since the preview. Preview again.'
  if (localToo && !sameSet(fresh.localPaths || [], localPaths)) return 'The local files changed since the preview. Preview again.'
  return null
}

export const SOURCE_LABELS = { claude: 'Claude', codex: 'Codex' }

export const STATE_LABELS = { 'only-remote': 'Not on this machine', identical: 'Up to date here', 'local-newer': 'Newer here', 'remote-newer': 'Newer in backup', conflict: 'Conflict', 'deleted-locally': 'Deleted on this machine' }

function localTime(iso) {
  const value = time(iso)
  if (value === null) return 'unknown'
  const date = new Date(value)
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// Every known fact about one session, one per line, for the hover tooltip of its row.
export function sessionDetails(row, { now = Date.now() } = {}) {
  const lines = [
    row.title || '(untitled session)',
    '',
    `Agent: ${SOURCE_LABELS[row.source] || row.source}${row.isSubagent ? ' (subagent)' : ''}`,
    `Session ID: ${row.sessionId}`,
    row.isSubagent && row.parentId ? `Parent session: ${row.parentId}` : null,
    `Machine: ${row.machine}`,
    `Project: ${row.project || 'unknown'}`,
    `Last updated: ${localTime(row.lastAt)} (${relativeTime(row.lastAt, now)})`,
    `Started: ${localTime(row.firstAt)}`,
    Number.isFinite(row.messageCount) ? `Messages: ${row.messageCount}` : null,
    `Size: ${formatSize(row.size)}`,
    row.state ? `State: ${STATE_LABELS[row.state] || row.state}` : null,
    `Backup: ${row.path}`
  ]
  return lines.filter(line => line !== null).join('\n')
}
