import { atom, read, set, plugin, storage, Stack, Heading, Text, Button, IconButton, Badge, Box, Row, Select, Input, Callout } from 'orca'
import type { PanelContext } from 'orca'
import { filterSessions, paginate, relativeTime, resumeCommand, formatSize, sessionDetails, SOURCE_LABELS, STATE_LABELS } from './session-filters.mjs'

type Check = { id: string; ok: boolean; skipped?: boolean; message: string; fix: string | null; blocking: boolean }
type Reason = { sessionId: string | null; source: string; path: string | null; reason: string; detail: string }
type Deleted = { hash: string; source: string; sessionId: string; paths: string[] }
type Status = {
  state: string; lastSuccess?: string; lastAttempt?: string; message?: string; fix?: string | null
  counts?: { backedUp: number; imported: number; updated: number; conflicts: number; deferred: number; excluded?: number; deletedLocally?: number }
  deferredReasons?: Reason[]; missingSources?: string[]; preflight?: Check[]; deletedLocally?: Deleted[]
}
type Row = {
  machine: string; source: string; hash: string; sessionId: string; parentId: string; isSubagent: boolean; title: string | null
  project: string | null; firstAt?: string | null; lastAt: string | null; messageCount?: number; size: number; path: string; paths: string[]; indexed: boolean; state: string; projectExists: boolean
}
type Sessions = { rows: Row[]; unidentifiable: { machine: string; source: string; path: string; size: number }[]; machines: string[]; thisMachine: string; stale: boolean; error: string | null; deletedLocally: Deleted[] }
type Conflict = { identity: { source: string; id: string }; hash: string; paths: string[]; chosen: string | null }
type PreviewItem = { path: string; state: string; hash: string | null; sessionId: string | null; source: string }
type OldPreview = { sessions: { machine: string; source: string; title: string | null; lastAt: string; hash: string; size: number }[]; hashes: string[]; count: number; totalSize: number; localPaths: string[] }
type RecentlyDeleted = { folder: string; sessionId: string; source: string; deletedAt: string; expiresAt: string; files: string[] }
type Confirm = { kind: 'session' | 'machine' | 'unidentifiable'; label: string; target: string; hashes: string[]; localPaths: string[] }

const REQUEST = { timeoutMs: 120000 }
// Rows per page: long lists stay short in a narrow sidebar.
const SESSIONS_PER_PAGE = 10, RESTORE_PER_PAGE = 10, DELETED_PER_PAGE = 5
const RESTORE_LABELS: Record<string, string> = { new: 'New', identical: 'Identical', 'remote-extends-local': 'Newer backup', 'local-extends-remote': 'Newer local session', conflict: 'Conflict' }
const REASON_LABELS: Record<string, string> = { 'not-idle': 'not idle long enough', open: 'still open', unidentifiable: 'not identifiable', other: 'other' }

// Shared with the worker through the plugin's storage, so the panel follows syncs as they happen.
const status = atom<Status | null>('backupStatus', null, { persist: 'storage' })
const activity = atom<{ busy: boolean; current: string | null }>('backupActivity', { busy: false, current: null }, { persist: 'storage' })
const working = atom(false)
const message = atom('')
const checks = atom<Check[] | null>(null)
const sessions = atom<Sessions | null>(null)
const conflicts = atom<Conflict[]>([])
const recentlyDeleted = atom<RecentlyDeleted[]>([])
const snapshotCommand = atom('')
// Sessions section
const sMachines = atom<string[]>([])
const sRange = atom('all')
const sFrom = atom('')
const sTo = atom('')
const sSource = atom('all')
const sText = atom('')
const sHideSubagents = atom(true)
const sPage = atom(0)
const dPage = atom(0)
const resumeFor = atom('')
const detailsFor = atom('')
// Restore section
const rMachine = atom('')
const rPreview = atom<PreviewItem[]>([])
const rSelected = atom<string[]>([])
const rFilter = atom('')
const rPage = atom(0)
// Manage section
const mSession = atom('')
const mUnidentified = atom('')
const mMachine = atom('')
const localToo = atom(false)
const months = atom('2')
const oldPreview = atom<OldPreview | null>(null)
const typedCount = atom('')
const confirm = atom<Confirm | null>(null)

const errorText = (error: unknown) => String((error as Error)?.message || error).replace(/^Error: /, '')
const rowKey = (row: Row) => `${row.machine}\0${row.hash}`

async function act(label: string, job: () => Promise<string | void>) {
  set(working, true)
  try { const text = await job(); set(message, text || '') }
  catch (error) { set(message, `${label} failed: ${errorText(error)}`) }
  finally { set(working, false) }
}

async function loadData() {
  try { set(recentlyDeleted, await plugin.request('deleted.list', {}, REQUEST) as RecentlyDeleted[]) } catch {}
  const current = read(status)
  if (!current || current.state === 'not-set-up') { await runChecks(); return }
  try {
    set(sessions, await plugin.request('sessions.list', {}, REQUEST) as Sessions)
    const list = await plugin.request('backups.list', {}, REQUEST) as { conflicts: Conflict[] }
    set(conflicts, list.conflicts)
  } catch (error) { set(message, `Could not load sessions: ${errorText(error)}`) }
}

async function runChecks() {
  try { set(checks, (await plugin.request('preflight.run', {}, REQUEST) as { checks: Check[] }).checks) }
  catch (error) { set(message, `Setup check failed: ${errorText(error)}`) }
}

async function syncNow() {
  await act('Sync', async () => { await plugin.request('sync.now', {}, REQUEST); return 'Sync started. This panel updates when it finishes.' })
}

async function syncSession(row: Row) {
  await act('Sync', async () => {
    const result = await plugin.request('session.sync', { hash: row.hash }, REQUEST) as { imported: number; updated: number; deletedLocally: boolean; deferredReasons: Reason[] }
    await loadData()
    if (result.deletedLocally) return 'This session was deleted on this machine; use "Restore here" under Deleted on this machine instead.'
    if (result.imported || result.updated) return `Session ${result.imported ? 'imported' : 'updated'}.`
    const reason = result.deferredReasons[0]
    return reason ? `Not synced: ${reason.detail}` : 'Nothing to sync; this machine already has the newest version.'
  })
}

async function restoreRow(row: Row) {
  await act('Restore', async () => {
    const result = await plugin.request('restore.sessions', { machine: row.machine, selected: [row.path] }, REQUEST) as { restored: number; skipped: number }
    await loadData()
    return result.restored ? 'Session restored to this machine.' : 'Not restored: this machine already has the session or a file at that path.'
  })
}

async function prepareSnapshot(path: string) {
  await act('Snapshot', async () => {
    const result = await plugin.request('conflicts.prepare', { path }, REQUEST) as { command: string }
    set(snapshotCommand, result.command)
    return 'Prepared an isolated snapshot. Run the command below; other session files stay unchanged.'
  })
}

async function chooseBranch(path: string) {
  await act('Choosing the branch', async () => {
    const result = await plugin.request('conflicts.resolve', { path }, REQUEST) as { status?: Status }
    await loadData()
    return result.status?.state === 'error' ? `Branch chosen, but sync failed: ${result.status.message}` : 'Branch chosen. Machines adopt it on their next sync once the session is idle; replaced versions stay in the backup and under ~/.local/share/orca-session-backup/replaced/.'
  })
}

async function previewRestore() {
  await act('Preview', async () => {
    const items = await plugin.request('restore.preview', { machine: read(rMachine) }, REQUEST) as PreviewItem[]
    set(rPreview, items); set(rSelected, []); set(rPage, 0)
    const count = (state: string) => items.filter(item => item.state === state).length
    return `Preview: ${count('new')} new, ${count('identical')} identical, ${count('remote-extends-local')} newer in backup, ${count('local-extends-remote')} newer here, ${count('conflict')} conflicts.`
  })
}

async function restore(selection: 'all-new' | string[]) {
  await act('Restore', async () => {
    const result = await plugin.request('restore.sessions', { machine: read(rMachine), selection: selection === 'all-new' ? 'all-new' : undefined, selected: selection === 'all-new' ? undefined : selection }, REQUEST) as { restored: number; skipped: number }
    set(rSelected, [])
    await previewRestore()
    return `Restored ${result.restored}; skipped ${result.skipped} already on this machine. Nothing was overwritten.`
  })
}

async function askDeleteSession(hash: string, label: string) {
  await act('Preview', async () => {
    const preview = await plugin.request('sessions.previewDelete', { hashes: [hash], localToo: read(localToo) }, REQUEST) as { hashes: string[]; localPaths: string[] }
    set(confirm, { kind: 'session', label, target: hash, hashes: preview.hashes, localPaths: preview.localPaths })
  })
}

async function confirmDelete() {
  const target = read(confirm)
  if (!target) return
  await act('Delete', async () => {
    let text
    if (target.kind === 'session') {
      const result = await plugin.request('sessions.delete', { hashes: target.hashes, localToo: read(localToo), localPaths: target.localPaths }, REQUEST) as { removed: number; local: { moved: string[]; skipped: { path: string; reason: string }[] } }
      text = `Removed ${result.removed} backup file(s).${localSummary(result.local)}`
    } else {
      const result = await plugin.request('backups.delete', { target: target.target }, REQUEST) as { removed: number }
      text = `Removed ${result.removed} backup file(s).`
    }
    set(confirm, null)
    await loadData()
    return `${text} Git history still holds the old content.`
  })
}

function localSummary(local: { moved: string[]; skipped: { path: string; reason: string }[] }) {
  if (!local.moved.length && !local.skipped.length) return ''
  return ` Moved ${local.moved.length} local file(s) to ~/.local/share/orca-session-backup/deleted/ for 7 days.${local.skipped.length ? ` Skipped ${local.skipped.length} in use: ${local.skipped.map(item => `${item.path} (${item.reason})`).join('; ')}.` : ''}`
}

function oldFilters() {
  const data = read(sessions)
  return { months: Number(read(months)), machines: read(sMachines), sources: read(sSource) !== 'all' ? [read(sSource)] : [], all: data?.machines || [] }
}

async function previewOld() {
  await act('Preview', async () => {
    const filters = oldFilters()
    set(oldPreview, await plugin.request('sessions.previewOld', { months: filters.months, machines: filters.machines, sources: filters.sources, localToo: read(localToo) }, REQUEST) as OldPreview)
    set(typedCount, '')
  })
}

async function deleteOld() {
  const preview = read(oldPreview)
  if (!preview) return
  await act('Delete', async () => {
    const filters = oldFilters()
    const result = await plugin.request('sessions.delete', { hashes: preview.hashes, typedCount: Number(read(typedCount)), localToo: read(localToo), localPaths: preview.localPaths, old: { months: filters.months, machines: filters.machines, sources: filters.sources } }, REQUEST) as { removed: number; sessions: number; local: { moved: string[]; skipped: { path: string; reason: string }[] } }
    set(oldPreview, null); set(typedCount, '')
    await loadData()
    return `Deleted ${result.sessions} session(s) (${result.removed} backup files) in one commit.${localSummary(result.local)} Git history still holds the old content.`
  })
}

async function restoreDeletedFolder(folder: string) {
  await act('Restore', async () => {
    const result = await plugin.request('deleted.restore', { folder }, REQUEST) as { restored: number; skipped: string[]; refused: string[]; kept: string[] }
    await loadData()
    return `Restored ${result.restored} file(s).${result.skipped.length ? ` Skipped ${result.skipped.length} that already exist.` : ''}${result.kept.length ? ` ${result.kept.length} existing file(s) differ from the deleted copy, so the deleted copy stays in Recently deleted: ${result.kept.join(', ')}` : ''}${result.refused.length ? ` Refused ${result.refused.length} outside the transcript folders.` : ''}`
  })
}

async function restoreDeletedLocally(hash: string) {
  await act('Restore', async () => {
    const result = await plugin.request('deletedLocally.restore', { hash }, REQUEST) as { path: string }
    await loadData()
    return `Restored to ${result.path}.`
  })
}

export function setup(ctx: PanelContext) {
  void loadData()
  let last = read(status)?.lastAttempt
  ctx.subscriptions.push(storage.onDidChange(change => {
    if (change.key !== 'backupStatus') return
    const next = read(status)?.lastAttempt
    if (next !== last && !read(working)) { last = next; void loadData() }
  }))
}

function CopyField({ label, value }: { label: string; value: string }) {
  return <Input label={`${label} (select and copy)`} value={value} />
}

// Each part of the panel is its own bordered block.
function Section({ title, children }: { title: string; children?: unknown }) {
  return <Box border radius="lg" background="card" padding="md" gap="sm">
    <Heading level={2}>{title}</Heading>
    {children}
  </Box>
}

// Previous and next around "Page x / y"; nothing when everything fits on one page.
function Pager({ page, pages, onPage }: { page: number; pages: number; onPage: (page: number) => void }) {
  if (pages <= 1) return null
  return <Row gap="xs" align="center" justify="between">
    <Button size="sm" variant="outline" disabled={page === 0} onPress={() => onPage(page - 1)}>‹ Previous</Button>
    <Text size="xs" muted>Page {page + 1} / {pages}</Text>
    <Button size="sm" variant="outline" disabled={page + 1 >= pages} onPress={() => onPage(page + 1)}>Next ›</Button>
  </Row>
}

function SetupSection() {
  const current = read(status)
  const list = read(checks) || current?.preflight || []
  const failing = list.filter(check => !check.ok && check.blocking && !check.skipped)
  const warnings = list.filter(check => !check.ok && !check.blocking)
  const counts = current?.counts
  const busy = read(activity)?.busy === true
  const tone = ({ ok: 'success', attention: 'warning', error: 'danger', 'not-set-up': 'warning' } as Record<string, 'success' | 'warning' | 'danger'>)[current?.state || 'not-set-up'] || 'neutral'
  const title = ({ ok: 'OK', attention: 'Needs attention', error: 'Error', 'not-set-up': 'Not set up' } as Record<string, string>)[current?.state || 'not-set-up'] || 'Unknown'
  return <Section title="Status">
    {busy ? <Callout title="Syncing, please wait">The list updates when the current operation finishes.</Callout> : null}
    {failing.length ? <Callout tone="warning" title="Set up Session Backup">
      <Stack gap="xs">
        {list.filter(check => check.blocking).map(check => <Text size="xs" tone={check.ok ? 'success' : check.skipped ? 'neutral' : 'danger'}>{check.ok ? '✓' : check.skipped ? '–' : '✗'} {check.message}</Text>)}
        {failing.filter(check => check.fix).map(check => <CopyField label={`Fix: ${check.message}`} value={check.fix || ''} />)}
      </Stack>
    </Callout> : null}
    {warnings.map(check => <Text size="xs" tone="warning">! {check.message}{check.fix ? ` ${check.fix}` : ''}</Text>)}
    <Callout tone={tone} title={title}>
      <Stack gap="xs">
        <Text size="xs">{current?.lastSuccess ? `Last successful sync ${relativeTime(current.lastSuccess)}.` : 'No successful sync yet.'}{current?.lastAttempt && current.lastAttempt !== current.lastSuccess ? ` Last attempt ${relativeTime(current.lastAttempt)}.` : ''}</Text>
        {current?.message ? <Text size="xs">{current.message}</Text> : null}
        {current?.state === 'error' && current.fix ? <CopyField label="Fix" value={current.fix} /> : null}
        {counts ? <Text size="xs" muted>Backed up {counts.backedUp} · imported {counts.imported} · updated {counts.updated} · conflicts {counts.conflicts} · deferred {counts.deferred} · deleted on this machine {counts.deletedLocally || 0}{counts.excluded ? ` · excluded ${counts.excluded}` : ''}</Text> : null}
        {current?.missingSources?.length ? <Text size="xs" muted>Missing folders: {current.missingSources.join(', ')}</Text> : null}
        {(current?.deferredReasons || []).slice(0, 5).map(reason => <Text size="xs" muted>Deferred ({REASON_LABELS[reason.reason] || reason.reason}): {reason.sessionId || reason.path || reason.source}. {reason.detail}</Text>)}
      </Stack>
    </Callout>
    {read(sessions)?.stale ? <Callout tone="warning" title="Session list may be out of date">{read(sessions)?.error || 'The last sync failed; showing the last index.'}</Callout> : null}
    <Row gap="xs" wrap>
      <Button tone="accent" disabled={busy || read(working)} onPress={syncNow}>Sync now</Button>
      <Button disabled={read(working)} onPress={() => act('Setup check', async () => { await runChecks(); return 'Setup checked.' })}>Check setup</Button>
      <Button disabled={read(working)} onPress={() => act('Refresh', async () => { await loadData() })}>Refresh</Button>
    </Row>
    {read(message) ? <Text size="xs">{read(message)}</Text> : null}
  </Section>
}

function ConflictsSection() {
  const open = read(conflicts).filter(conflict => !conflict.chosen)
  if (!open.length) return null
  return <Section title="Conflicts">
    {open.map(conflict => <Callout tone="warning" title={`${conflict.identity.source} session ${conflict.identity.id}`}>
      <Stack gap="xs">
        <Text size="xs">Each branch is kept. Choose one to continue on every machine, or open one in an isolated copy.</Text>
        {conflict.paths.map((path, index) => <Stack gap="xs">
          <Text size="xs" weight="medium">Branch {index + 1}: {path.split('/')[1]} · {path.split('/').slice(2).join('/')}</Text>
          <Row gap="xs" wrap>
            <Button size="sm" disabled={read(working)} onPress={() => chooseBranch(path)}>Continue branch {index + 1} everywhere</Button>
            <Button size="sm" variant="outline" disabled={read(working)} onPress={() => prepareSnapshot(path)}>Prepare isolated snapshot of branch {index + 1}</Button>
          </Row>
        </Stack>)}
      </Stack>
    </Callout>)}
    {read(snapshotCommand) ? <Callout title="Continue in an isolated home"><Stack gap="xs"><CopyField label="Command" value={read(snapshotCommand)} /><Text size="xs">Authentication and agent configuration may be needed in this separate home.</Text></Stack></Callout> : null}
  </Section>
}

function toggle(list: string[], value: string) { return list.includes(value) ? list.filter(item => item !== value) : [...list, value] }

function SessionRow({ row, thisMachine }: { row: Row; thisMachine: string }) {
  const command = resumeCommand(row, { pathExists: () => row.projectExists })
  const shown = read(resumeFor) === rowKey(row)
  const details = read(detailsFor) === rowKey(row)
  const busy = read(working)
  return <Box border radius="md" padding="sm" gap="xs">
    <Row gap="xs" align="center">
      <Badge tone={row.source === 'claude' ? 'accent' : 'success'}>{SOURCE_LABELS[row.source] || row.source}</Badge>
      {row.isSubagent ? <Badge>Subagent</Badge> : null}
      <Text weight="medium" truncate>{row.title || '(untitled session)'}</Text>
      <IconButton icon="info" label={details ? 'Hide session details' : 'Show session details'} variant={details ? 'solid' : 'ghost'} size="sm" onPress={() => set(detailsFor, details ? '' : rowKey(row))} />
    </Row>
    {details ? <Box border radius="md" background="muted" padding="sm" gap="xs" maxHeight={180} scroll="y">
      {sessionDetails(row).split('\n').filter(Boolean).map(line => <Text size="xs">{line}</Text>)}
    </Box> : null}
    <Text size="xs" muted>{row.machine}{row.machine === thisMachine ? ' (this machine)' : ''} · {relativeTime(row.lastAt)} · {row.project || 'unknown project'} · {STATE_LABELS[row.state] || row.state}{row.indexed ? '' : ' · not indexed'}</Text>
    <Row gap="xs" wrap>
      <Button size="sm" variant="outline" disabled={!command} tooltip={shown ? 'Hide the resume command.' : 'Show the command that resumes this session in a terminal, to select and copy.'} onPress={() => set(resumeFor, shown ? '' : rowKey(row))}>{shown ? 'Hide' : 'Resume'}</Button>
      {['only-remote', 'remote-newer'].includes(row.state) ? <Button size="sm" variant="outline" disabled={busy} tooltip="Sync this session now instead of waiting for the next sync. A local copy in use is never replaced." onPress={() => syncSession(row)}>Sync</Button> : null}
      {row.state === 'only-remote' ? <Button size="sm" variant="outline" disabled={busy} tooltip="Copy this session from the backup to this machine." onPress={() => restoreRow(row)}>Restore</Button> : null}
      {row.state === 'conflict' ? <Button size="sm" variant="outline" disabled={busy} tooltip="Prepare a separate agent home with this version to resume it there; everything else stays as it is." onPress={() => prepareSnapshot(row.path)}>Snapshot</Button> : null}
    </Row>
    {shown && command ? <CopyField label="Resume command" value={command} /> : null}
  </Box>
}

function currentFilters() {
  return { machines: read(sMachines), sources: read(sSource) !== 'all' ? [read(sSource)] : [], range: read(sRange), from: read(sFrom), to: read(sTo), text: read(sText), hideSubagents: read(sHideSubagents) }
}

function SessionsSection() {
  const data = read(sessions)
  if (!data) return null
  const filtered = filterSessions(data.rows, currentFilters())
  const page = paginate(filtered.rows, read(sPage), SESSIONS_PER_PAGE)
  const chosen = read(sMachines)
  return <Section title="Sessions">
    <Row gap="xs" wrap>
      <Button size="sm" variant={chosen.length ? 'outline' : 'solid'} onPress={() => { set(sMachines, []); set(sPage, 0) }}>All machines</Button>
      {data.machines.map(machine => <Button size="sm" variant={chosen.includes(machine) ? 'solid' : 'outline'} onPress={() => { set(sMachines, toggle(chosen, machine)); set(sPage, 0) }}>{machine === data.thisMachine ? `${machine} (this machine)` : machine}</Button>)}
    </Row>
    <Row gap="xs" wrap>
      <Select label="Last updated" value={read(sRange)} options={[{ value: 'all', label: 'Any time' }, { value: 'today', label: 'Today' }, { value: '7d', label: 'Last 7 days' }, { value: '30d', label: 'Last 30 days' }, { value: 'custom', label: 'Custom range' }]} onChange={value => { set(sRange, value); set(sPage, 0) }} />
      <Select label="Source" value={read(sSource)} options={[{ value: 'all', label: 'Claude and Codex' }, { value: 'claude', label: 'Claude' }, { value: 'codex', label: 'Codex' }]} onChange={value => { set(sSource, value); set(sPage, 0) }} />
    </Row>
    {read(sRange) === 'custom' ? <Row gap="xs"><Input label="From (YYYY-MM-DD)" value={read(sFrom)} onChange={value => { set(sFrom, value); set(sPage, 0) }} /><Input label="To (YYYY-MM-DD)" value={read(sTo)} onChange={value => { set(sTo, value); set(sPage, 0) }} /></Row> : null}
    <Input label="Search title or project" type="search" value={read(sText)} onChange={value => { set(sText, value); set(sPage, 0) }} />
    <Button size="sm" variant="outline" onPress={() => { set(sHideSubagents, !read(sHideSubagents)); set(sPage, 0) }}>Hide subagents: {read(sHideSubagents) ? 'On' : 'Off'}</Button>
    {filtered.error ? <Text size="xs" tone="danger">{filtered.error}</Text> : <Text size="xs" muted>{page.total} session(s)</Text>}
    {page.rows.map(row => <SessionRow row={row} thisMachine={data.thisMachine} />)}
    <Pager page={page.page} pages={page.pages} onPage={next => { set(sPage, next); set(detailsFor, ''); set(resumeFor, '') }} />
    {data.unidentifiable.length ? <Stack gap="xs">
      <Text size="xs" weight="medium">Unidentifiable backups ({data.unidentifiable.length})</Text>
      <Text size="xs" muted>These files have no complete session identity. They can be deleted one at a time under Manage.</Text>
      {data.unidentifiable.slice(0, 20).map(item => <Text size="xs" muted>{item.path}</Text>)}
    </Stack> : null}
  </Section>
}

function DeletedHereSection() {
  const data = read(sessions)
  if (!data?.deletedLocally.length) return null
  const titles = new Map(data.rows.map(row => [row.hash, row.title]))
  const page = paginate(data.deletedLocally, read(dPage), DELETED_PER_PAGE)
  return <Section title={`Deleted on this machine (${data.deletedLocally.length})`}>
    <Text size="xs" tone="warning">These sessions were deleted here but are still in the backup. Sync does not bring them back.</Text>
    {page.rows.map(entry => <Box border radius="md" padding="sm" gap="xs">
      <Row gap="xs" align="center">
        <Badge tone={entry.source === 'claude' ? 'accent' : 'success'}>{SOURCE_LABELS[entry.source] || entry.source}</Badge>
        <Text size="xs" weight="medium" truncate>{titles.get(entry.hash) || entry.sessionId}</Text>
      </Row>
      <Row gap="xs" wrap>
        <Button size="sm" variant="outline" disabled={read(working)} tooltip="Copy this session from the backup back to this machine." onPress={() => restoreDeletedLocally(entry.hash)}>Restore here</Button>
        <Button size="sm" variant="ghost" tone="danger" disabled={read(working)} tooltip="Delete this session from the backup on every machine; it will not be uploaded again." onPress={() => askDeleteSession(entry.hash, titles.get(entry.hash) || entry.sessionId)}>Delete everywhere</Button>
      </Row>
    </Box>)}
    <Pager page={page.page} pages={page.pages} onPage={next => set(dPage, next)} />
  </Section>
}

function RestoreSection() {
  const data = read(sessions)
  if (!data) return null
  const query = read(rFilter).toLowerCase()
  const items = read(rPreview).filter(item => item.path.toLowerCase().includes(query))
  const page = paginate(items, read(rPage), RESTORE_PER_PAGE)
  const selected = read(rSelected)
  const machine = read(rMachine)
  return <Section title="Restore">
    <Text size="xs" muted>Copies sessions from another machine's backup. Existing files are never overwritten.</Text>
    <Select label="Source machine" value={machine} options={data.machines.map(name => ({ value: name, label: name === data.thisMachine ? `${name} (this machine)` : name }))} onChange={value => { set(rMachine, value); set(rPreview, []); set(rSelected, []); set(rPage, 0) }} />
    <Row><Button disabled={!machine || read(working)} onPress={previewRestore}>Preview</Button></Row>
    {read(rPreview).length ? <Stack gap="xs">
      <Input label="Filter restore preview" value={read(rFilter)} onChange={value => { set(rFilter, value); set(rPage, 0) }} />
      {page.rows.map(item => <Row gap="xs" align="center">
        {item.state === 'new' ? <Button size="sm" variant={selected.includes(item.path) ? 'solid' : 'outline'} onPress={() => set(rSelected, toggle(selected, item.path))}>{selected.includes(item.path) ? 'Selected' : 'Select'}</Button> : null}
        <Text size="xs" truncate>{RESTORE_LABELS[item.state] || item.state}: {item.path.slice(`machines/${machine}/`.length)}</Text>
      </Row>)}
      <Text size="xs" muted>{items.length} file(s)</Text>
      <Pager page={page.page} pages={page.pages} onPage={next => set(rPage, next)} />
      <Row gap="xs" wrap>
        <Button disabled={read(working) || !read(rPreview).some(item => item.state === 'new')} onPress={() => restore('all-new')}>Restore all new</Button>
        <Button disabled={read(working) || !selected.length} onPress={() => restore(selected)}>Restore selected ({selected.length})</Button>
      </Row>
    </Stack> : null}
  </Section>
}

function ManageSection() {
  const data = read(sessions)
  const deleted = read(recentlyDeleted)
  const target = read(confirm)
  const preview = read(oldPreview)
  const busy = read(working)
  const filtered = data ? filterSessions(data.rows, currentFilters()).rows : []
  const sessionOptions = filtered.slice(0, 200).map(row => ({ value: row.hash, label: `${row.machine} · ${relativeTime(row.lastAt)} · ${row.title || row.sessionId}` }))
  const chosenRow = filtered.find(row => row.hash === read(mSession))
  return <Section title="Manage and delete">
    <Text size="xs" muted>Deleting removes backups from GitHub on every machine and stops them from being uploaded again. Git history still holds old content.</Text>
    <Button size="sm" variant={read(localToo) ? 'solid' : 'outline'} tone={read(localToo) ? 'danger' : 'neutral'} onPress={() => { set(localToo, !read(localToo)); set(confirm, null); set(oldPreview, null) }}>Also delete the local transcripts on this machine: {read(localToo) ? 'On' : 'Off'}</Button>
    {data ? <Stack gap="xs">
      <Select label={`Session (${filtered.length} match the Sessions filters${filtered.length > 200 ? '; first 200 shown' : ''})`} value={read(mSession)} options={sessionOptions} onChange={value => { set(mSession, value); set(confirm, null) }} />
      <Row><Button tone="danger" variant="outline" disabled={busy || !chosenRow} onPress={() => chosenRow && askDeleteSession(chosenRow.hash, chosenRow.title || chosenRow.sessionId)}>Delete session</Button></Row>
      {data.unidentifiable.length ? <Stack gap="xs">
        <Select label="Unidentifiable backup" value={read(mUnidentified)} options={data.unidentifiable.slice(0, 200).map(item => ({ value: item.path, label: item.path }))} onChange={value => set(mUnidentified, value)} />
        <Row><Button tone="danger" variant="outline" disabled={busy || !read(mUnidentified)} onPress={() => set(confirm, { kind: 'unidentifiable', label: read(mUnidentified), target: read(mUnidentified), hashes: [], localPaths: [] })}>Delete unidentifiable backup</Button></Row>
      </Stack> : null}
      <Select label="Machine backup" value={read(mMachine)} options={data.machines.map(name => ({ value: name, label: name === data.thisMachine ? `${name} (this machine)` : name }))} onChange={value => set(mMachine, value)} />
      <Row><Button tone="danger" variant="outline" disabled={busy || !read(mMachine)} onPress={() => set(confirm, { kind: 'machine', label: read(mMachine), target: `machines/${read(mMachine)}`, hashes: [], localPaths: [] })}>Delete machine backup</Button></Row>
    </Stack> : null}
    {target ? <Callout tone="danger" title="Confirm deletion">
      <Stack gap="xs">
        <Text size="xs">{target.label}</Text>
        <Text size="xs">{target.kind === 'session' ? 'Every copy of this session on every machine is removed from the backup, including conflict branches and subagent transcripts, and it will not sync again.' : target.kind === 'machine' ? 'A deleted machine name cannot sync again.' : 'This backup file is removed on its own.'}</Text>
        {target.kind === 'session' && read(localToo) ? <Stack gap="xs">
          <Text size="xs" tone="danger" weight="semibold">This deletes local files and cannot be undone. They are kept under ~/.local/share/orca-session-backup/deleted/ for 7 days.</Text>
          {target.localPaths.length ? target.localPaths.map(path => <Text size="xs">{path}</Text>) : <Text size="xs" muted>No local file of this session exists on this machine.</Text>}
        </Stack> : <Text size="xs" muted>Local files on this machine are kept.</Text>}
        <Row gap="xs"><Button tone="danger" disabled={busy} onPress={confirmDelete}>Confirm delete</Button><Button onPress={() => set(confirm, null)}>Cancel</Button></Row>
      </Stack>
    </Callout> : null}
    {data ? <Stack gap="xs">
      <Input label="Months" value={read(months)} onChange={value => { set(months, value); set(oldPreview, null) }} />
      <Row><Button tone="danger" variant="outline" disabled={busy} onPress={previewOld}>Delete sessions older than {read(months) || '?'} months…</Button></Row>
      <Text size="xs" muted>Uses the machine and source filters from Sessions. Age is the most recent activity on any machine.</Text>
    </Stack> : null}
    {preview ? <Callout tone="danger" title={`${preview.count} session(s), ${formatSize(preview.totalSize)}`}>
      <Stack gap="xs">
        {preview.sessions.slice(0, 100).map(session => <Text size="xs">{session.machine} · {session.title || session.hash.slice(0, 12)} · {relativeTime(session.lastAt)}</Text>)}
        {preview.sessions.length > 100 ? <Text size="xs" muted>…and {preview.sessions.length - 100} more.</Text> : null}
        {read(localToo) ? <Stack gap="xs">
          <Text size="xs" tone="danger" weight="semibold">This deletes local files and cannot be undone. They are kept under ~/.local/share/orca-session-backup/deleted/ for 7 days.</Text>
          {preview.localPaths.slice(0, 100).map(path => <Text size="xs">{path}</Text>)}
          {preview.localPaths.length > 100 ? <Text size="xs" muted>…and {preview.localPaths.length - 100} more local files.</Text> : null}
        </Stack> : <Text size="xs" muted>Only backup copies are removed; local files are kept.</Text>}
        {preview.count ? <Stack gap="xs">
          <Input label={`Type ${preview.count} to confirm`} value={read(typedCount)} onChange={value => set(typedCount, value)} />
          <Row gap="xs" wrap>
            <Button tone="danger" disabled={busy || read(typedCount).trim() !== String(preview.count)} onPress={deleteOld}>Delete {preview.count} session(s)</Button>
            <Button onPress={() => set(oldPreview, null)}>Cancel bulk delete</Button>
          </Row>
        </Stack> : <Row><Button onPress={() => set(oldPreview, null)}>Close preview</Button></Row>}
      </Stack>
    </Callout> : null}
    {deleted.length ? <Stack gap="xs">
      <Heading level={3}>Recently deleted</Heading>
      <Text size="xs" muted>Local files deleted through this panel. Each folder is removed 7 days after its deletion. Restoring does not remove the backup exclusion.</Text>
      {deleted.map(item => <Row gap="xs" align="center" wrap>
        <Text size="xs">{item.source} {item.sessionId} · deleted {relativeTime(item.deletedAt)} · {item.files.length} file(s)</Text>
        <Button size="sm" variant="outline" disabled={busy} onPress={() => restoreDeletedFolder(item.folder)}>Restore {item.sessionId.slice(0, 8)}</Button>
      </Row>)}
    </Stack> : null}
  </Section>
}

export default function Panel() {
  return <Stack gap="md">
    <Heading>Session Backup</Heading>
    <SetupSection />
    <ConflictsSection />
    <SessionsSection />
    <DeletedHereSection />
    <RestoreSection />
    <ManageSection />
  </Stack>
}
