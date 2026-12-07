import { createHash } from 'node:crypto'

// Extract only explicit session identifiers; paths and filenames are aliases.
export function sessionIdentity(source, snapshot) {
  if (!['codex', 'claude'].includes(source)) throw new TypeError('Unsupported session source.')
  if (!Buffer.isBuffer(snapshot)) throw new TypeError('Snapshot must be a buffer.')
  if (!snapshot.length || snapshot.at(-1) !== 10) return null
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(snapshot) } catch { return null }
  const ids = new Set()
  for (const line of text.slice(0, -1).split('\n')) {
    let record
    try { record = JSON.parse(line) } catch { return null }
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue
    const value = source === 'codex' && record.type === 'session_meta'
      ? record.payload?.id
      : source === 'claude' ? record.sessionId : undefined
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' || !value.length || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) return null
    ids.add(value)
    if (ids.size > 1) return null
  }
  if (ids.size !== 1) return null
  return { source, id: ids.values().next().value }
}

export function sessionIdentityHash(identity) {
  return createHash('sha256').update(JSON.stringify([identity.source, identity.id])).digest('hex')
}
