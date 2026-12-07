// Compare immutable snapshots; callers must separately account for active writers.
export function compareSnapshots(local, remote) {
  if (!Buffer.isBuffer(local) || !Buffer.isBuffer(remote)) throw new TypeError('Snapshots must be buffers.')
  if (!completeJsonl(local) || !completeJsonl(remote)) return 'incomplete'
  if (local.equals(remote)) return 'identical'
  if (local.length < remote.length && remote.subarray(0, local.length).equals(local)) return 'remote-extends-local'
  if (remote.length < local.length && local.subarray(0, remote.length).equals(remote)) return 'local-extends-remote'
  return 'conflict'
}

function completeJsonl(snapshot) {
  if (!snapshot.length) return true
  if (snapshot.at(-1) !== 10) return false
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(snapshot)
    for (const line of text.slice(0, -1).split('\n')) JSON.parse(line)
    return true
  } catch { return false }
}
