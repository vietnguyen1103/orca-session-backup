import { compareSnapshots } from './session-comparison.mjs'
import { sessionIdentity } from './session-identity.mjs'

// Group by explicit identity and retain every maximal, non-prefix branch.
export function findSessionConflicts(snapshots) {
  const groups = new Map()
  for (const snapshot of snapshots) {
    const identity = sessionIdentity(snapshot.source, snapshot.bytes)
    if (!identity) continue
    const key = JSON.stringify([identity.source, identity.id])
    if (!groups.has(key)) groups.set(key, { identity, snapshots: [] })
    groups.get(key).snapshots.push(snapshot)
  }
  const conflicts = []
  for (const { identity, snapshots: versions } of groups.values()) {
    const branches = []
    for (const version of versions) {
      let covered = false
      for (let i = branches.length - 1; i >= 0; i--) {
        const relation = compareSnapshots(version.bytes, branches[i].bytes)
        if (relation === 'identical' || relation === 'remote-extends-local') { covered = true; break }
        if (relation === 'local-extends-remote') branches.splice(i, 1)
      }
      if (!covered) branches.push(version)
    }
    if (branches.length > 1) conflicts.push({ identity, branches })
  }
  return conflicts
}
