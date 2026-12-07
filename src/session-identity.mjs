import { createHash } from 'node:crypto'

// Extract only explicit session identifiers; paths and filenames are aliases.
export function sessionIdentity(source, snapshot) {
  if (!['codex', 'claude'].includes(source)) throw new TypeError('Unsupported session source.')
  if (!Buffer.isBuffer(snapshot)) throw new TypeError('Snapshot must be a buffer.')
  if (!snapshot.length || snapshot.at(-1) !== 10) return null
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(snapshot) } catch { return null }
  // Claude resumes and forks copy the parent's records (with the parent's sessionId)
  // before the new session's records, so a Claude transcript is identified by its
  // final run of sessionIds. Claude subagent transcripts share the parent's sessionId
  // and are told apart by their agentId. Codex transcripts must name exactly one session.
  const ids = []
  for (const line of text.slice(0, -1).split('\n')) {
    let record
    try { record = JSON.parse(line) } catch { return null }
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue
    const value = source === 'codex' && record.type === 'session_meta'
      ? record.payload?.id
      : source === 'claude' ? record.sessionId : undefined
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' || !value.length || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) return null
    const agent = source === 'claude' ? record.agentId : undefined
    if (agent !== undefined && agent !== null && (typeof agent !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(agent))) return null
    const key = agent ? `${value}/agent-${agent}` : value
    if (ids.at(-1) === key) continue
    if (ids.includes(key) || (source === 'codex' && ids.length)) return null
    ids.push(key)
  }
  if (!ids.length) return null
  return { source, id: ids.at(-1) }
}

export function sessionIdentityHash(identity) {
  return createHash('sha256').update(JSON.stringify([identity.source, identity.id])).digest('hex')
}
