import { join } from 'node:path'
import { mkdir, readFile } from 'node:fs/promises'
import { sessionIdentity, sessionIdentityHash } from './session-identity.mjs'
import { MACHINE_PATTERN, parseBackupPath } from './backup-paths.mjs'
import { decodeTranscript } from './transcript-file.mjs'
import { atomicBackupWrite } from './repo-checkout.mjs'

// Each machine commits `catalog/<machine>.json`, an index of its own backups, so any machine can
// list every session right after a pull without reading every transcript. The catalog holds titles
// and project paths from transcripts and is exactly as sensitive as they are.
export const CATALOG_VERSION = 1
export const catalogFile = machine => `catalog/${machine}.json`
const TITLE_LENGTH = 80

const clean = text => String(text).replace(/\s+/g, ' ').trim()
const cut = text => { const value = clean(text); return value.length > TITLE_LENGTH ? `${value.slice(0, TITLE_LENGTH - 1)}…` : value }
// Injected context (instructions, environment, command wrappers) starts with a tag or a heading.
const isPrompt = text => typeof text === 'string' && clean(text) && !/^\s*(<|# AGENTS\.md|Caveat:)/.test(text)

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const part = content.find(item => item && typeof item.text === 'string' && (item.type === 'text' || item.type === 'input_text'))
  return part ? part.text : null
}

// Title, project, times and size of a transcript, or null when it has no complete identity.
// Title records are best effort (their shape changes between agent versions); the first user
// message is the fallback that always works.
export function extractEntry(source, bytes) {
  const identity = Buffer.isBuffer(bytes) && bytes.length ? sessionIdentity(source, bytes) : null
  if (!identity) return null
  let title = null, prompt = null, project = null, firstAt = null, lastAt = null, messageCount = 0
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line) continue
    let record
    try { record = JSON.parse(line) } catch { continue }
    if (!record || typeof record !== 'object') continue
    const time = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
    if (Number.isFinite(time)) {
      if (firstAt === null || time < firstAt) firstAt = time
      if (lastAt === null || time > lastAt) lastAt = time
    }
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : {}
    if (source === 'claude') {
      if (typeof record.cwd === 'string' && !project) project = record.cwd
      if (record.type === 'custom-title' && typeof record.customTitle === 'string' && clean(record.customTitle)) title = { rank: 3, text: record.customTitle }
      else if (record.type === 'ai-title' && typeof record.aiTitle === 'string' && clean(record.aiTitle) && (title?.rank ?? 0) <= 2) title = { rank: 2, text: record.aiTitle }
      else if (record.type === 'summary' && typeof record.summary === 'string' && clean(record.summary) && (title?.rank ?? 0) <= 1) title = { rank: 1, text: record.summary }
      if (record.type === 'user' || record.type === 'assistant') {
        messageCount++
        if (record.type === 'user' && !record.isMeta && !prompt && record.message?.role === 'user') {
          const text = textOf(record.message.content)
          if (isPrompt(text)) prompt = text
        }
      }
    } else {
      if (record.type === 'session_meta' && typeof payload.cwd === 'string') project = payload.cwd
      if (record.type === 'turn_context' && typeof payload.cwd === 'string' && !project) project = payload.cwd
      if (record.type === 'event_msg' && payload.type === 'thread_name_updated' && typeof payload.thread_name === 'string' && clean(payload.thread_name)) title = { rank: 3, text: payload.thread_name }
      if (record.type === 'response_item' && payload.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
        messageCount++
        if (payload.role === 'user' && !prompt) {
          const text = textOf(payload.content)
          if (isPrompt(text)) prompt = text
        }
      }
    }
  }
  const agent = identity.id.indexOf('/agent-')
  return {
    hash: sessionIdentityHash(identity),
    sessionId: identity.id,
    parentId: agent >= 0 ? identity.id.slice(0, agent) : identity.id,
    isSubagent: agent >= 0,
    title: title ? cut(title.text) : prompt ? cut(prompt) : null,
    project,
    firstAt: firstAt === null ? null : new Date(firstAt).toISOString(),
    lastAt: lastAt === null ? null : new Date(lastAt).toISOString(),
    messageCount
  }
}

// The catalog record of one backup file; unidentifiable files are kept as such, never dropped.
export function catalogEntry(path, blob, raw) {
  const parsed = parseBackupPath(path)
  const bytes = decodeTranscript(raw, path)
  const entry = bytes && extractEntry(parsed.source, bytes)
  return entry ? { blob, source: parsed.source, size: raw.length, ...entry } : { blob, source: parsed.source, size: raw.length, unidentifiable: true }
}

function parseCatalog(text, machine) {
  const value = JSON.parse(text)
  if (!value || value.version !== CATALOG_VERSION || (machine && value.machine !== machine) || !value.entries || typeof value.entries !== 'object' || Array.isArray(value.entries)) throw new Error('Invalid catalog file.')
  return value
}

async function readCatalogFile(root, machine) {
  try { return parseCatalog(await readFile(join(root, ...catalogFile(machine).split('/')), 'utf8'), machine) }
  catch { return null }
}

const serialize = catalog => JSON.stringify({ version: CATALOG_VERSION, machine: catalog.machine, entries: Object.fromEntries(Object.entries(catalog.entries).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) }, null, 2) + '\n'

// A catalog file's text keeping only entries for `tracked` paths (used to settle rebase conflicts).
export function filterCatalogText(text, tracked) {
  let catalog
  try { catalog = parseCatalog(text) } catch { return text }
  catalog.entries = Object.fromEntries(Object.entries(catalog.entries).filter(([path]) => tracked.has(path)))
  return serialize(catalog)
}

// path → blob of tracked backups under `prefix`, from the index.
async function indexedBlobs(git, prefix) {
  const blobs = new Map()
  for (const record of (await git('ls-files', '-s', '-z', '--', prefix)).split('\0')) {
    const match = /^\d+ ([0-9a-f]{40,64}) \d\t(.+)$/s.exec(record)
    if (match && parseBackupPath(match[2])) blobs.set(match[2], match[1])
  }
  return blobs
}

// Bring this machine's catalog up to date with its staged backups and stage it. Only files whose
// blob changed are read again. Returns the number of files read.
export async function updateOwnCatalog(root, git, machine, { read = path => readFile(path) } = {}) {
  const previous = await readCatalogFile(root, machine)
  const entries = {}
  let reread = 0
  for (const [path, blob] of await indexedBlobs(git, `machines/${machine}/`)) {
    const known = previous?.entries[path]
    if (known && known.blob === blob) { entries[path] = known; continue }
    reread++
    entries[path] = catalogEntry(path, blob, await read(join(root, ...path.split('/'))))
  }
  const file = catalogFile(machine), full = join(root, ...file.split('/'))
  const text = serialize({ machine, entries })
  if (previous && serialize(previous) === text) return reread
  await mkdir(join(root, 'catalog'), { recursive: true })
  await atomicBackupWrite(root, full, Buffer.from(text))
  await git('add', '--', file)
  return reread
}

// Every session row from every machine's catalog. A path the catalog does not describe (no
// catalog yet, or a stale entry) is read from the checkout and marked `indexed: false`; nothing is
// written for another machine. Paths that are no longer tracked are ignored.
export async function readCatalog(root, git) {
  const blobs = await indexedBlobs(git, 'machines/')
  const catalogs = new Map(), rows = new Map(), unidentifiable = []
  for (const [path, blob] of blobs) {
    const machine = path.split('/')[1]
    if (!catalogs.has(machine)) catalogs.set(machine, MACHINE_PATTERN.test(machine) ? await readCatalogFile(root, machine) : null)
    let entry = catalogs.get(machine)?.entries[path], indexed = true
    if (!entry || entry.blob !== blob) {
      indexed = false
      try { entry = catalogEntry(path, blob, await readFile(join(root, ...path.split('/')))) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    }
    if (entry.unidentifiable || !entry.hash) { unidentifiable.push({ machine, source: entry.source, path, size: entry.size }); continue }
    const key = `${machine}\0${entry.hash}`
    const row = rows.get(key)
    const better = !row || (entry.lastAt || '') > (row.lastAt || '') || ((entry.lastAt || '') === (row.lastAt || '') && entry.size > row.size)
    const paths = [...(row?.paths || []), path]
    if (better) rows.set(key, { machine, source: entry.source, hash: entry.hash, sessionId: entry.sessionId, parentId: entry.parentId, isSubagent: entry.isSubagent, title: entry.title, project: entry.project, firstAt: entry.firstAt, lastAt: entry.lastAt, size: entry.size, messageCount: entry.messageCount, path, paths, indexed: indexed && (row?.indexed ?? true) })
    else rows.set(key, { ...row, paths, indexed: row.indexed && indexed })
  }
  return { rows: [...rows.values()], unidentifiable, machines: [...catalogs.keys()].sort() }
}

// Drop the entries of removed paths from each affected machine's catalog and stage the change.
export async function removeCatalogEntries(root, git, paths) {
  const byMachine = new Map()
  for (const path of paths) {
    const machine = path.split('/')[1]
    if (!byMachine.has(machine)) byMachine.set(machine, new Set())
    byMachine.get(machine).add(path)
  }
  for (const [machine, removed] of byMachine) {
    const catalog = await readCatalogFile(root, machine)
    if (!catalog) continue
    const before = Object.keys(catalog.entries).length
    catalog.entries = Object.fromEntries(Object.entries(catalog.entries).filter(([path]) => !removed.has(path)))
    if (Object.keys(catalog.entries).length === before) continue
    await atomicBackupWrite(root, join(root, ...catalogFile(machine).split('/')), Buffer.from(serialize(catalog)))
    await git('add', '--', catalogFile(machine))
  }
}
