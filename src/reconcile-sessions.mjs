import { compareSnapshots } from './session-comparison.mjs'
import { sessionIdentity, sessionIdentityHash } from './session-identity.mjs'

// Pure decision step: never choose one of several divergent branches.
export function planSessionImports(snapshots, excludedSessions = []) {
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
    if (!groups.has(hash)) groups.set(hash, { identity, local: [], remote: [] })
    groups.get(hash)[snapshot.local ? 'local' : 'remote'].push(snapshot)
  }
  const imports = [], conflicts = [], deferred = [...unknownRemote]
  for (const group of groups.values()) {
    if (!group.remote.length) continue
    if (unknownLocalSources.has(group.identity.source)) { deferred.push(group.identity); continue }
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
    if (group.local.some(local => compareSnapshots(local.bytes, remote.bytes) === 'conflict')) conflicts.push(group.identity)
    else if (group.local.some(local => compareSnapshots(local.bytes, remote.bytes) === 'remote-extends-local')) deferred.push(group.identity)
  }
  return { imports, conflicts, deferred }
}
