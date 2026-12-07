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
export function planSessionImports(snapshots, excludedSessions = [], resolutions = {}) {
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
    if (!group.remote.length) continue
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
