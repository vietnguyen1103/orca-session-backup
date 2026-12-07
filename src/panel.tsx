import { atom, read, set, plugin, Stack, Heading, Text, Button, Row, Select, Input, Callout } from 'orca'

const files = atom<string[]>([])
const machine = atom('')
const filter = atom('')
const selected = atom('')
const confirmation = atom('')
const message = atom('Choose Refresh to load backups.')
const busy = atom(false)
const page = atom(0)
const status = atom('Backup status has not been loaded.')
const preview = atom<{ path: string; state: string }[]>([])
const restoreChoice = atom('')
type Conflict = { identity: { source: string; id: string }; paths: string[]; chosen: string | null }
const conflicts = atom<Conflict[]>([])
const branchPath = atom('')
const branchCommand = atom('')
const stateLabels: Record<string, string> = { new: 'New', identical: 'Identical', 'remote-extends-local': 'Newer backup', 'local-extends-remote': 'Newer local session', conflict: 'Conflict' }

async function refresh() {
  set(busy, true)
  try {
    const health = await plugin.request('backups.status') as { state: string; lastSuccess?: string; fileCount?: number; imported?: number; updated?: number; conflicts?: number; deferred?: number; missingSources?: string[]; message?: string }
    set(status, `${health.state}: ${`${health.message || ''}${health.lastSuccess ? `; last success ${health.lastSuccess}, ${health.fileCount} files, ${health.imported || 0} imported, ${health.updated || 0} updated, ${health.conflicts || 0} conflicts, ${health.deferred || 0} deferred` : '; no successful backup yet'}`}${health.missingSources?.length ? `; missing sources: ${health.missingSources.join(', ')}` : ''}`)
    const result = await plugin.request('backups.list') as { files: string[]; conflicts: Conflict[] }
    set(files, result.files); set(selected, ''); set(confirmation, ''); set(page, 0)
    set(conflicts, result.conflicts)
    set(message, `Loaded ${result.files.length} session files; ${result.conflicts.filter(c => !c.chosen).length} unresolved divergent sessions.`)
  } catch (error) { set(message, `Could not load backups: ${String(error)}`) }
  finally { set(busy, false) }
}
async function previewSessions() {
  set(busy, true)
  try {
    const result = await plugin.request('restore.preview', { machine: read(machine) }) as { path: string; state: string }[]
    set(preview, result); set(restoreChoice, '')
    set(message, `Restore preview: ${result.filter(x => x.state === 'new').length} new, ${result.filter(x => x.state === 'identical').length} identical, ${result.filter(x => x.state === 'remote-extends-local').length} remote updates, ${result.filter(x => x.state === 'local-extends-remote').length} local updates, ${result.filter(x => x.state === 'conflict').length} conflicts.`)
  } catch (error) { set(message, `Preview failed: ${String(error)}`) } finally { set(busy, false) }
}
async function restoreChoiceNow() {
  set(busy, true)
  try {
    const result = await plugin.request('restore.selected', { machine: read(machine), selected: [read(restoreChoice)] }) as { restored: number; skipped: number }
    set(message, `Restored ${result.restored}; skipped ${result.skipped} existing files.`)
    set(preview, []); set(restoreChoice, '')
  } catch (error) { set(message, `Restore failed: ${String(error)}`) } finally { set(busy, false) }
}
async function remove() {
  const target = read(confirmation)
  if (!target) return
  set(busy, true)
  try {
    const result = await plugin.request('backups.delete', { target }) as { removed: number }
    set(confirmation, ''); set(busy, false)
    await refresh()
    set(message, `Removed ${result.removed} backup file(s). Existing Git history remains.`)
  } catch (error) { set(message, `Could not remove backup: ${String(error)}`) }
  finally { set(busy, false) }
}
async function prepareSnapshot(path: string) {
  set(busy, true)
  try {
    const result = await plugin.request('conflicts.prepare', { path }) as { command: string }
    set(branchCommand, result.command)
    set(message, 'Prepared an isolated snapshot. Authenticate in the isolated home if required, then run the command below.')
  } catch (error) { set(message, `Could not prepare snapshot: ${String(error)}`) }
  finally { set(busy, false) }
}
async function chooseBranch() {
  set(busy, true)
  try {
    const result = await plugin.request('conflicts.resolve', { path: read(branchPath) }) as { status?: { state?: string; message?: string } }
    set(busy, false)
    await refresh()
    set(message, result.status?.state === 'error' ? `Branch chosen, but sync failed: ${result.status.message}` : 'Branch chosen. Machines adopt it on their next sync once the session is idle; replaced versions stay in the backup and under ~/.local/share/orca-session-backup/replaced/.')
  } catch (error) { set(message, `Could not choose branch: ${String(error)}`) }
  finally { set(busy, false) }
}
async function prepareBranch() { await prepareSnapshot(read(branchPath)) }
async function preparePreviewBranch() { await prepareSnapshot(read(restoreChoice)) }
export default function Panel() {
  const all = read(files), current = read(machine), query = read(filter).toLowerCase()
  const machines = [...new Set(all.map(p => p.split('/')[1]))].sort()
  const found = all.filter(p => p.startsWith(`machines/${current}/`) && p.toLowerCase().includes(query))
  const currentPage = Math.min(read(page), Math.max(0, Math.ceil(found.length / 100) - 1))
  const options = found.slice(currentPage * 100, currentPage * 100 + 100).map(p => ({ value: p, label: p.slice(`machines/${current}/`.length) }))
  const previewPage = read(preview).filter(x => x.path.toLowerCase().includes(query)).slice(currentPage * 100, currentPage * 100 + 100)
  const target = read(confirmation)
  return <Stack gap="sm">
    <Heading>Session backups</Heading>
    <Text muted size="xs">Remove backups from GitHub. Local sessions and older Git commits remain.</Text>
    <Row gap="xs"><Button disabled={read(busy)} onPress={refresh}>Refresh</Button></Row>
    <Text size="xs">{read(status)}</Text>
    <Text size="xs">{read(message)}</Text>
    {read(conflicts).map(conflict => <Callout tone={conflict.chosen ? 'success' : 'warning'} title={`${conflict.chosen ? 'Resolved' : 'Divergent'} ${conflict.identity.source} session ${conflict.identity.id}`}><Text>{conflict.paths.join(' | ')}</Text><Text>{conflict.chosen ? `Continuing ${conflict.chosen}; other branches are retained.` : 'All branches are retained. Select a snapshot below to continue it on every machine, or prepare an isolated copy.'}</Text></Callout>)}
    <Select label="Conflicting snapshot" value={read(branchPath)} options={read(conflicts).flatMap(conflict => conflict.paths.map(path => ({ value: path, label: `${conflict.identity.source}: ${path}` })))} onChange={v => { set(branchPath, v); set(branchCommand, '') }} />
    <Row gap="xs"><Button disabled={!read(branchPath) || read(busy)} onPress={chooseBranch}>Continue this branch everywhere</Button><Button disabled={!read(branchPath) || read(busy)} onPress={prepareBranch}>Prepare selected snapshot</Button></Row>
    {read(branchCommand) ? <Callout title="Continue in an isolated home"><Text>{read(branchCommand)}</Text><Text>Authentication and agent configuration may be required in this separate home. Other session files remain unchanged.</Text></Callout> : null}
    <Select label="Machine" value={current} options={machines.map(m => ({ value: m, label: `${m} (${all.filter(p => p.startsWith(`machines/${m}/`)).length})` }))} onChange={v => { set(machine, v); set(selected, ''); set(confirmation, ''); set(page, 0); set(preview, []); set(restoreChoice, '') }} />
    <Button disabled={!current || read(busy)} onPress={previewSessions}>Preview restore</Button>
    <Select label="Select session to restore" value={read(restoreChoice)} options={previewPage.map(x => ({ value: x.path, label: `${stateLabels[x.state] || x.state}: ${x.path.slice(`machines/${current}/`.length)}` }))} onChange={v => set(restoreChoice, v)} />
    <Button disabled={!read(restoreChoice) || read(busy) || !read(preview).some(x => x.path === read(restoreChoice) && x.state === 'new')} onPress={restoreChoiceNow}>Restore selected session</Button>
    <Button disabled={!read(restoreChoice) || read(busy)} onPress={preparePreviewBranch}>Prepare selected snapshot</Button>
    <Input label="Filter session path" value={read(filter)} onChange={v => { set(filter, v); set(page, 0); set(selected, '') }} />
    <Select label={`Session (${found.length})`} value={read(selected)} options={options} onChange={v => { set(selected, v); set(confirmation, '') }} />
    <Row gap="xs"><Button disabled={currentPage === 0} onPress={() => set(page, currentPage - 1)}>Previous</Button><Text>Page {currentPage + 1} / {Math.max(1, Math.ceil(found.length / 100))}</Text><Button disabled={(currentPage + 1) * 100 >= found.length} onPress={() => set(page, currentPage + 1)}>Next</Button></Row>
    <Row gap="xs"><Button tone="danger" disabled={!read(selected) || read(busy)} onPress={() => set(confirmation, read(selected))}>Delete session</Button><Button tone="danger" disabled={!current || read(busy)} onPress={() => set(confirmation, `machines/${current}`)}>Delete machine backup</Button></Row>
    {target ? <Callout tone="warning" title="Confirm deletion"><Text>{target}</Text><Text>{target.split('/').length > 2 ? 'Every copy of this session on every machine is removed from the backup, including its subagent transcripts, and it will not sync again.' : 'A deleted machine name cannot sync again.'} Local files are kept. Git history retains old content.</Text><Row gap="xs"><Button tone="danger" disabled={read(busy)} onPress={remove}>Confirm delete</Button><Button onPress={() => set(confirmation, '')}>Cancel</Button></Row></Callout> : null}
  </Stack>
}
