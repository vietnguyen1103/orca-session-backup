import { createHash } from 'node:crypto'
import { compareSnapshots } from './session-comparison.mjs'
import { sessionIdentity, sessionIdentityHash } from './session-identity.mjs'

// A resolution records the snapshot the user chose: its byte length and SHA-256.
export function descendsFrom(bytes, resolution) {
  return !!resolution && bytes.length >= resolution.size && compareSnapshots(bytes, bytes) !== 'incomplete' &&
    createHash('sha256').update(bytes.subarray(0, resolution.size)).digest('hex') === resolution.sha256
}

// The longest snapshot continuing the chosen branch, or 'conflict' when its continuations diverge.
export function resolvedTarget(versions, resolution) {
  const candidates = versions.filter(version => descendsFrom(version.bytes, resolution))
  if (!candidates.length) return null
  const target = candidates.reduce((a, b) => b.bytes.length > a.bytes.length ? b : a)
  return candidates.every(c => ['identical', 'remote-extends-local'].includes(compareSnapshots(c.bytes, target.bytes))) ? target : 'conflict'
}

// Pure decision step: never choose one of several divergent branches unless the user resolved them.
// Sessions in `deletedLocally` were removed on this machine and are neither imported nor updated.
export function planSessionImports(snapshots, excludedSessions = [], resolutions = {}, deletedLocally = new Set()) {
  const groups = new Map(), unknownLocalSources = new Set(), unknownRemote = []
  const excluded = new Set(excludedSessions)
  for (const snapshot of snapshots) {
    const identity = sessionIdentity(snapshot.source, snapshot.bytes)
    if (!identity) {
      if (snapshot.local) unknownLocalSources.add(snapshot.source)
      else unknownRemote.push({ source: snapshot.source, path: snapshot.path })
      continue
    }
    const hash = sessionIdentityHash(identity)
    if (excluded.has(hash)) continue
    if (!groups.has(hash)) groups.set(hash, { hash, identity, local: [], remote: [] })
    groups.get(hash)[snapshot.local ? 'local' : 'remote'].push(snapshot)
  }
  const imports = [], conflicts = [], deferred = [...unknownRemote], updates = []
  // Updating an existing local transcript requires exactly one local copy.
  const update = (group, remote) => {
    if (group.local.length === 1) updates.push({ identity: group.identity, local: group.local[0], remote })
    else deferred.push(group.identity)
  }
  for (const group of groups.values()) {
    if (!group.remote.length || deletedLocally.has(group.hash)) continue
    if (unknownLocalSources.has(group.identity.source)) { deferred.push(group.identity); continue }
    const target = resolvedTarget([...group.local, ...group.remote], resolutions[group.hash])
    if (target === 'conflict') { conflicts.push(group.identity); continue }
    if (target) {
      if (target.local) continue
      if (!group.local.length) { imports.push(target); continue }
      const relation = compareSnapshots(group.local[0].bytes, target.bytes)
      if (relation === 'incomplete') deferred.push(group.identity)
      else if (relation !== 'identical') update(group, target)
      continue
    }
    const branches = []
    for (const version of group.remote) {
      if (branches.some(branch => ['identical', 'remote-extends-local'].includes(compareSnapshots(version.bytes, branch.bytes)))) continue
      for (let i = branches.length - 1; i >= 0; i--) {
        if (compareSnapshots(version.bytes, branches[i].bytes) === 'local-extends-remote') branches.splice(i, 1)
      }
      branches.push(version)
    }
    if (branches.length > 1) { conflicts.push(group.identity); continue }
    const remote = branches[0]
    if (!group.local.length) { imports.push(remote); continue }
    const relations = group.local.map(local => compareSnapshots(local.bytes, remote.bytes))
    if (relations.includes('conflict')) conflicts.push(group.identity)
    else if (relations.includes('incomplete')) deferred.push(group.identity)
    else if (relations.includes('remote-extends-local')) update(group, remote)
  }
  return { imports, conflicts, deferred, updates }
}

// Versions that no other version extends: one entry means the backups agree.
export function maximalBranches(versions) {
  const branches = []
  for (const version of versions) {
    if (branches.some(branch => ['identical', 'remote-extends-local'].includes(compareSnapshots(version.bytes, branch.bytes)))) continue
    for (let i = branches.length - 1; i >= 0; i--) {
      if (compareSnapshots(version.bytes, branches[i].bytes) === 'local-extends-remote') branches.splice(i, 1)
    }
    branches.push(version)
  }
  return branches
}

const identify = snapshot => {
  const identity = snapshot.bytes?.length ? sessionIdentity(snapshot.source, snapshot.bytes) : null
  return identity ? { identity, hash: sessionIdentityHash(identity) } : null
}

// A session is deleted on this machine when this machine once had it (its own backup holds it, or
// the import ledger recorded importing it) and no local file of the same identity exists any more.
// Paths do not matter, so archiving and compression are not deletions. Nothing is classified for
// an agent whose transcript folder is missing or that has an unidentifiable local file.
export function findDeletedLocally(ownBackups, localSnapshots, presentSources, ledger = {}) {
  const unknown = new Set(), local = new Set()
  for (const snapshot of localSnapshots) {
    const known = identify(snapshot)
    if (known) local.add(known.hash)
    else unknown.add(snapshot.source)
  }
  const seen = new Map()
  for (const snapshot of ownBackups) {
    const known = identify(snapshot)
    if (!known) continue
    if (!seen.has(known.hash)) seen.set(known.hash, { hash: known.hash, source: known.identity.source, sessionId: known.identity.id, paths: [] })
    seen.get(known.hash).paths.push(snapshot.path)
  }
  for (const [hash, entry] of Object.entries(ledger)) {
    if (!seen.has(hash)) seen.set(hash, { hash, source: entry.source, sessionId: entry.sessionId, paths: [] })
  }
  const deleted = new Map()
  for (const [hash, entry] of seen) {
    if (presentSources.has(entry.source) && !unknown.has(entry.source) && !local.has(hash)) deleted.set(hash, entry)
  }
  return deleted
}

const STATE_BY_RELATION = { identical: 'identical', 'remote-extends-local': 'remote-newer', 'local-extends-remote': 'local-newer', conflict: 'conflict', incomplete: 'local-newer' }

// For each backed-up session, how this machine's copy relates to the version it would continue:
// only-remote, identical, local-newer, remote-newer or conflict.
export function localSessionStates(localSnapshots, backupSnapshots, resolutions = {}) {
  const groups = new Map()
  const add = (snapshot, side) => {
    const known = identify(snapshot)
    if (!known) return
    if (!groups.has(known.hash)) groups.set(known.hash, { local: [], backups: [] })
    groups.get(known.hash)[side].push(snapshot)
  }
  for (const snapshot of localSnapshots) add(snapshot, 'local')
  for (const snapshot of backupSnapshots) add(snapshot, 'backups')
  const states = {}
  for (const [hash, { local, backups }] of groups) {
    if (!backups.length) continue
    const localMtime = Math.max(0, ...local.map(snapshot => snapshot.mtimeMs || 0))
    if (!local.length) { states[hash] = { state: 'only-remote' }; continue }
    let target = resolvedTarget([...local, ...backups], resolutions[hash])
    if (!target) {
      const branches = maximalBranches(backups)
      target = branches.length > 1 ? 'conflict' : branches[0]
    }
    states[hash] = { state: target === 'conflict' ? 'conflict' : STATE_BY_RELATION[compareSnapshots(local[0].bytes, target.bytes)], localMtime }
  }
  return states
}
