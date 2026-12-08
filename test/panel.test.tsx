import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mount, mockHost } from 'orca/testing'
import * as panel from '../src/panel.tsx'
import { okStatus, notSetUpChecks, sessionsList, conflict, oldPreview } from '../src/panel-fixtures.mjs'

const labels = (view: Awaited<ReturnType<typeof mount>>) => view.findAll({ type: 'Button' }).map(button => button.text)
// Buttons that belong to one section-wide action must be unique; per-row actions repeat by design.
const perRow = /^(Resume|Hide|Sync|Restore|Snapshot|Select|Selected|‹ Previous|Next ›)$/

function healthyHost(conflicts: unknown[] = [], requests: Record<string, unknown> = {}) {
  return mockHost({ storage: { backupStatus: okStatus }, requests: { 'sessions.list': sessionsList, 'backups.list': { files: [], conflicts }, 'deleted.list': [], ...requests } })
}

test('a machine that is not set up shows the checklist with the repository command to copy', async () => {
  const view = await mount(panel, { host: mockHost({ storage: { backupStatus: { state: 'not-set-up', preflight: notSetUpChecks } }, requests: { 'preflight.run': { ok: false, checks: notSetUpChecks }, 'deleted.list': [] } }) })
  assert.deepEqual(view.errors, [])
  assert.ok(view.find({ text: /Set up Session Backup/ }))
  const fix = view.find({ label: /Fix: Repository me\/sessions was not found/ })
  assert.equal(view.valueOf(fix!), 'gh repo create me/sessions --private')
  assert.equal(view.find({ text: 'Sessions' }), null)
})

test('a healthy machine lists sessions with machine and age, and has no conflicts section', async () => {
  const view = await mount(panel, { host: healthyHost() })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.equal(view.find({ type: 'Heading', text: 'Conflicts' }), null)
  assert.ok(view.find({ text: /desk · 3 hours ago · \/work\/app/ }))
  assert.equal(view.findAll({ type: 'Badge', text: 'Codex' }).length, 1)
  assert.equal(view.findAll({ type: 'Badge', text: 'Claude' }).length, 3)
  assert.equal(view.find({ text: 'Agent: Codex' }), null)
  const infos = view.findAll({ type: 'IconButton', label: 'Show session details' })
  // Rows are newest first, so the third row is Session 3.
  await view.press(infos[2])
  const box = view.findAll({ type: 'Box' }).find(node => node.props.scroll)
  assert.deepEqual([box?.props.maxHeight, box?.props.scroll], [180, 'y'])
  for (const line of ['Session 3', 'Agent: Codex', 'Project: /work/api']) assert.ok(view.find({ type: 'Text', text: line }), line)
  assert.equal(view.findAll({ type: 'IconButton', label: 'Hide session details' }).length, 1)
  const unique = labels(view).filter(label => !perRow.test(label))
  assert.deepEqual(unique, [...new Set(unique)])
  await view.press({ type: 'Button', text: 'desk' })
  assert.equal(view.findAll({ text: /^desk · / }).length, 2)
  assert.equal(view.findAll({ text: /^laptop · / }).length, 0)
  await view.press({ type: 'Button', text: 'Resume' })
  assert.match(String(view.valueOf({ label: /Resume command/ })), /^cd '\/work\/app' && claude --resume 12345678-/)
})

test('conflicts appear only when there is one, with a distinct label per branch action', async () => {
  const view = await mount(panel, { host: healthyHost([conflict]) })
  assert.ok(view.find({ type: 'Heading', text: 'Conflicts' }))
  const unique = labels(view).filter(label => !perRow.test(label))
  assert.deepEqual(unique, [...new Set(unique)])
  assert.ok(unique.includes('Continue branch 2 everywhere') && unique.includes('Prepare isolated snapshot of branch 1'))
})

test('bulk delete needs the typed count before it can run', async () => {
  const requests: unknown[] = []
  const view = await mount(panel, { host: healthyHost([], { 'sessions.previewOld': (input: unknown) => { requests.push(input); return oldPreview }, 'sessions.delete': { removed: 1, sessions: 1, local: { moved: [], skipped: [] } } }) })
  await view.press({ type: 'Button', text: /Delete sessions older than 2 months/ })
  assert.deepEqual(requests, [{ months: 2, machines: [], sources: [], localToo: false }])
  assert.ok(view.find({ text: /Old experiment/ }))
  const remove = view.find({ type: 'Button', text: 'Delete 1 session(s)' })!
  assert.equal(remove.disabled, true)
  await view.type({ label: 'Type 1 to confirm' }, '1')
  assert.equal(view.find({ type: 'Button', text: 'Delete 1 session(s)' })!.disabled, false)
  await view.press({ type: 'Button', text: 'Delete 1 session(s)' })
  const sent = view.host.callsOf('plugin.request').find((call: any) => call.name === 'sessions.delete') as any
  assert.deepEqual([sent.input.typedCount, sent.input.hashes, sent.input.localToo], [1, oldPreview.hashes, false])
})

test('turning on local deletion shows the warning and the exact local files', async () => {
  const view = await mount(panel, { host: healthyHost([], { 'sessions.previewOld': { ...oldPreview, localPaths: ['/home/me/.claude/projects/p/900.jsonl'] } }) })
  await view.press({ type: 'Button', text: /Also delete the local transcripts on this machine: Off/ })
  await view.press({ type: 'Button', text: /Delete sessions older than 2 months/ })
  assert.ok(view.find({ text: /This deletes local files and cannot be undone/ }))
  assert.ok(view.find({ text: '/home/me/.claude/projects/p/900.jsonl' }))
})

test('sessions deleted on this machine show the agent and short actions with explanations on hover', async () => {
  const deleted = { hash: 'd'.repeat(64), source: 'codex', sessionId: '12345678-1234-4234-8234-0000000000dd', paths: [] }
  const view = await mount(panel, { host: healthyHost([], { 'sessions.list': { ...sessionsList, deletedLocally: [deleted] } }) })
  assert.deepEqual([view.errors, view.warnings], [[], []])
  assert.ok(view.find({ type: 'Heading', text: 'Deleted on this machine (1)' }))
  assert.ok(view.find({ type: 'Text', text: deleted.sessionId }))
  const restore = view.find({ type: 'Button', text: 'Restore here' }), remove = view.find({ type: 'Button', text: 'Delete everywhere' })
  assert.match(String(restore?.props.tooltip), /back to this machine/)
  assert.match(String(remove?.props.tooltip), /every machine/)
})

test('session row actions use short labels and explain themselves on hover', async () => {
  const view = await mount(panel, { host: healthyHost() })
  for (const label of ['Resume', 'Sync', 'Restore']) {
    const button = view.findAll({ type: 'Button', text: label })[0]
    assert.ok(button, label)
    assert.ok(String(button.props.tooltip || '').length > 20, label)
  }
})

test('long lists are paged: 10 sessions and 5 deleted-here entries per page', async () => {
  const base = sessionsList.rows[0]
  const rows = Array.from({ length: 23 }, (_, n) => ({ ...base, hash: String(n).padStart(64, 'a'), title: `Paged ${n}`, lastAt: new Date(Date.now() - n * 60000).toISOString() }))
  const deletedLocally = Array.from({ length: 7 }, (_, n) => ({ hash: String(n).padStart(64, 'd'), source: 'claude', sessionId: `12345678-1234-4234-8234-00000000000${n}`, paths: [] }))
  const view = await mount(panel, { host: healthyHost([], { 'sessions.list': { ...sessionsList, rows, deletedLocally } }) })
  assert.deepEqual([view.errors, view.warnings], [[], []])
  assert.equal(view.findAll({ type: 'Text', text: /^Paged / }).length, 10)
  assert.ok(view.find({ text: 'Page 1 / 3' }))
  assert.ok(view.find({ text: 'Page 1 / 2' }))
  assert.equal(view.findAll({ type: 'Button', text: 'Restore here' }).length, 5)
  await view.press(view.findAll({ type: 'Button', text: 'Next ›' })[0])
  assert.ok(view.find({ type: 'Text', text: 'Paged 10' }))
  assert.equal(view.find({ type: 'Text', text: 'Paged 0' }), null)
  for (const title of ['Status', 'Sessions', 'Deleted on this machine (7)', 'Restore', 'Manage and delete']) assert.ok(view.find({ type: 'Heading', text: title }), title)
})

test('the restore preview is paged 10 files at a time', async () => {
  const items = Array.from({ length: 25 }, (_, n) => ({ path: `machines/desk/claude/projects/p/file-${n}.jsonl`, state: 'identical', hash: null, sessionId: null, source: 'claude' }))
  const view = await mount(panel, { host: healthyHost([], { 'restore.preview': items }) })
  await view.select({ label: 'Source machine' }, 'desk')
  await view.press({ type: 'Button', text: 'Preview' })
  assert.equal(view.findAll({ type: 'Text', text: /file-\d+\.jsonl$/ }).length, 10)
  assert.ok(view.find({ text: 'Page 1 / 3' }))
  assert.ok(view.find({ text: '25 file(s)' }))
})
