import { join } from 'node:path'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { isTranscriptName, parseBackupPath, sourceRoots } from './backup-paths.mjs'
import { decodeTranscript, isCompressedName } from './transcript-file.mjs'
import { sessionIdentity, sessionIdentityHash } from './session-identity.mjs'

// The file's bytes, or null when it changed while being read (an agent is still writing it).
export async function stableRead(path) {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile()) return null
  const bytes = await readFile(path)
  const after = await lstat(path, { bigint: true })
  return before.ino === after.ino && before.dev === after.dev && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs ? bytes : null
}

// A snapshot carries the on-disk bytes (`raw`) and the decoded JSONL content (`bytes`). Pure
// reconciliation code only sees `bytes`; an unreadable or undecodable file has empty `bytes`,
// which makes it unidentifiable like a broken JSONL file.
export function snapshotOf(source, path, raw, extra = {}) {
  const bytes = (raw && decodeTranscript(raw, path)) || Buffer.alloc(0)
  return { source, path, raw: raw || Buffer.alloc(0), bytes, ...extra }
}

export function snapshotIdentity(snapshot) {
  const identity = snapshot.bytes.length ? sessionIdentity(snapshot.source, snapshot.bytes) : null
  return identity ? { identity, hash: sessionIdentityHash(identity) } : null
}

// Every local transcript, and which agents have their transcript folder at all. A missing folder is
// a missing source (for example an unmounted home), never a sign that its sessions were deleted.
export async function scanLocalSessions(config) {
  const snapshots = [], present = new Set(), missing = [], unreadable = new Set()
  for (const { source, folder, root } of sourceRoots(config)) {
    let info = null
    try { info = await lstat(root) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (info?.isDirectory()) { if (folder !== 'archived_sessions') present.add(source) }
    else missing.push(root)
    await walk(root, async path => {
      let raw = null, mtimeMs = 0
      try { raw = await stableRead(path); mtimeMs = (await lstat(path)).mtimeMs } catch (error) { if (error.code !== 'ENOENT') throw error }
      snapshots.push(snapshotOf(source, path, raw, { local: true, mtimeMs }))
    }, () => unreadable.add(source))
  }
  // Without zstd, compressed transcripts are invisible; their sessions must not look deleted.
  for (const source of unreadable) present.delete(source)
  return { snapshots, present, missing }
}

// Calls `visit(path)` for every transcript file under `dir`, and `unreadable(path)` for a compressed
// transcript this runtime cannot decompress; symbolic links are never followed.
export async function walk(dir, visit, unreadable = () => {}) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return; throw error }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) await walk(path, visit, unreadable)
    else if (entry.isFile() && isTranscriptName(entry.name)) await visit(path)
    else if (entry.isFile() && isCompressedName(entry.name)) unreadable(path)
  }
}

export async function readBackupSnapshot(root, path) {
  const parsed = parseBackupPath(path)
  if (!parsed) return null
  let raw = null
  try { raw = await stableRead(join(root, ...path.split('/'))) } catch (error) { if (error.code !== 'ENOENT') throw error }
  return snapshotOf(parsed.source, path, raw, { machine: parsed.machine })
}
