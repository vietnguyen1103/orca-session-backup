import { test } from 'node:test'
import assert from 'node:assert/strict'
import { filterSessions, paginate, resumeCommand, previewOldSessions, dateBounds, relativeTime, monthsBefore, sessionDetails } from '../src/session-filters.mjs'

const now = new Date(2026, 11, 8, 12, 0, 0).getTime()
const at = (days, hours = 0) => new Date(now - days * 86400000 - hours * 3600000).toISOString()
const uuid = n => `12345678-1234-4234-8234-${String(n).padStart(12, '0')}`
const row = (n, extra = {}) => ({ machine: 'laptop', source: 'claude', hash: `h${n}`, sessionId: uuid(n), parentId: uuid(n), isSubagent: false, title: `Session ${n}`, project: '/work/app', lastAt: at(n), size: 10, ...extra })

test('filters by machines, sources, text and subagents, newest first', () => {
  const rows = [row(3), row(1, { machine: 'desk' }), row(2, { source: 'codex', title: 'Fix login', project: '/work/api' }), row(4, { isSubagent: true })]
  assert.deepEqual(filterSessions(rows, { now }).rows.map(r => r.hash), ['h1', 'h2', 'h3'])
  assert.deepEqual(filterSessions(rows, { machines: ['laptop'], now }).rows.map(r => r.hash), ['h2', 'h3'])
  assert.deepEqual(filterSessions(rows, { machines: ['laptop', 'desk'], now }).rows.length, 3)
  assert.deepEqual(filterSessions(rows, { sources: ['codex'], now }).rows.map(r => r.hash), ['h2'])
  assert.deepEqual(filterSessions(rows, { text: 'API', now }).rows.map(r => r.hash), ['h2'])
  assert.deepEqual(filterSessions(rows, { text: 'login', now }).rows.map(r => r.hash), ['h2'])
  assert.equal(filterSessions(rows, { hideSubagents: false, now }).rows.length, 4)
})

test('date ranges: today, 7 days, 30 days and inclusive custom days', () => {
  const rows = [row(0, { hash: 'today', lastAt: new Date(2026, 11, 8, 0, 30).toISOString() }), row(0, { hash: 'yesterday', lastAt: new Date(2026, 11, 7, 23, 59).toISOString() }), row(10, { hash: 'ten' }), row(40, { hash: 'forty' }), row(0, { hash: 'none', lastAt: null })]
  const ids = options => filterSessions(rows, { ...options, now }).rows.map(r => r.hash).sort()
  assert.deepEqual(ids({ range: 'today' }), ['today'])
  assert.deepEqual(ids({ range: '7d' }), ['today', 'yesterday'])
  assert.deepEqual(ids({ range: '30d' }), ['ten', 'today', 'yesterday'])
  assert.deepEqual(ids({ range: 'custom', from: '2026-12-07', to: '2026-12-07' }), ['yesterday'])
  assert.deepEqual(ids({ range: 'custom', from: '2026-11-28', to: '2026-12-08' }), ['ten', 'today', 'yesterday'])
  assert.deepEqual(ids({ range: 'all' }).length, 5)
  assert.match(filterSessions(rows, { range: 'custom', from: '2026-02-30', now }).error, /YYYY-MM-DD/)
  assert.match(dateBounds({ range: 'custom', from: '2026-12-09', to: '2026-12-01', now }).error, /after/)
})

test('pages of 50', () => {
  const rows = Array.from({ length: 120 }, (_, i) => i)
  assert.deepEqual(paginate(rows, 0).rows.length, 50)
  assert.deepEqual([paginate(rows, 2).rows.length, paginate(rows, 2).pages], [20, 3])
  assert.equal(paginate(rows, 99).page, 2)
})

test('resume commands for both agents, with a quoted cd only when the project exists here', () => {
  assert.equal(resumeCommand(row(1)), `claude --resume ${uuid(1)}`)
  assert.equal(resumeCommand(row(1, { source: 'codex' })), `codex resume ${uuid(1)}`)
  assert.equal(resumeCommand(row(1, { project: "/work/it's" }), { pathExists: () => true }), `cd '/work/it'\\''s' && claude --resume ${uuid(1)}`)
  assert.equal(resumeCommand(row(1, { sessionId: 'not-a-uuid', parentId: 'not-a-uuid' })), null)
  assert.equal(resumeCommand(row(1, { isSubagent: true, sessionId: `${uuid(1)}/agent-x`, parentId: uuid(1) })), `claude --resume ${uuid(1)}`)
})

test('old sessions: boundary kept, recent activity anywhere keeps a session, rows without time skipped', () => {
  const cutoff = monthsBefore(now, 2)
  const iso = ms => new Date(ms).toISOString()
  const rows = [
    row(1, { hash: 'old', lastAt: iso(cutoff - 1) }),
    row(2, { hash: 'boundary', lastAt: iso(cutoff) }),
    row(3, { hash: 'mixed', sessionId: uuid(3), parentId: uuid(3), lastAt: iso(cutoff - 86400000) }),
    row(3, { hash: 'mixed', sessionId: uuid(3), parentId: uuid(3), machine: 'desk', lastAt: at(1) }),
    row(4, { hash: 'untimed', lastAt: null }),
    row(5, { hash: 'local-active', lastAt: iso(cutoff - 1) }),
    row(6, { hash: 'parent', sessionId: uuid(6), parentId: uuid(6), lastAt: iso(cutoff - 1) }),
    row(6, { hash: 'child', sessionId: `${uuid(6)}/agent-a`, parentId: uuid(6), isSubagent: true, lastAt: at(1) }),
    row(7, { hash: 'codex-old', source: 'codex', machine: 'desk', lastAt: iso(cutoff - 1) })
  ]
  const preview = previewOldSessions(rows, { now, localLastAt: { 'local-active': now - 1000 } })
  assert.deepEqual(preview.hashes, ['codex-old', 'old'])
  assert.equal(preview.count, 2)
  assert.equal(preview.totalSize, 20)
  assert.deepEqual(previewOldSessions(rows, { now, machines: ['laptop'], localLastAt: { 'local-active': now - 1000 } }).hashes, ['old'])
  assert.deepEqual(previewOldSessions(rows, { now, sources: ['codex'] }).hashes, ['codex-old'])
  assert.match(previewOldSessions(rows, { now, months: 0 }).error, /whole number/)
})

test('relative times', () => {
  assert.equal(relativeTime(at(0, 0), now), 'just now')
  assert.equal(relativeTime(new Date(now - 3 * 60000).toISOString(), now), '3 minutes ago')
  assert.equal(relativeTime(at(1), now), 'yesterday')
  assert.equal(relativeTime(null, now), 'unknown time')
})

import { bulkDeleteRefusal } from '../src/session-filters.mjs'
test('bulk delete is refused unless the typed count and the exact previewed set still match', () => {
  const fresh = { count: 2, hashes: ['a', 'b'], localPaths: ['/l/a.jsonl'] }
  assert.equal(bulkDeleteRefusal(fresh, { typedCount: '2', hashes: ['b', 'a'] }), null)
  assert.match(bulkDeleteRefusal(fresh, { typedCount: '3', hashes: ['a', 'b'] }), /Type 2/)
  assert.match(bulkDeleteRefusal(fresh, { typedCount: '2', hashes: ['a', 'c'] }), /changed since the preview/)
  assert.match(bulkDeleteRefusal(fresh, { typedCount: '2', hashes: ['a', 'b'], localToo: true, localPaths: [] }), /local files changed/)
  assert.equal(bulkDeleteRefusal(fresh, { typedCount: '2', hashes: ['a', 'b'], localToo: true, localPaths: ['/l/a.jsonl'] }), null)
})

test('session details list the full title and every known fact, one per line', () => {
  const now = Date.parse('2026-12-08T12:00:00Z')
  const row = { title: 'A very long title that the row cuts off', source: 'claude', isSubagent: true, sessionId: 'p/agent-1', parentId: 'p', machine: 'desk', project: '/work/app', firstAt: '2026-12-08T08:00:00Z', lastAt: '2026-12-08T10:00:00Z', messageCount: 12, size: 2048, state: 'remote-newer', path: 'machines/desk/claude/projects/x/p.jsonl' }
  const lines = sessionDetails(row, { now }).split('\n')
  assert.equal(lines[0], row.title)
  for (const line of ['Agent: Claude (subagent)', 'Session ID: p/agent-1', 'Parent session: p', 'Machine: desk', 'Project: /work/app', 'Messages: 12', 'Size: 2.0 KB', 'State: Newer in backup', 'Backup: machines/desk/claude/projects/x/p.jsonl']) assert.ok(lines.includes(line), line)
  assert.ok(lines.some(line => line.startsWith('Last updated: ') && line.endsWith('(2 hours ago)')))
  const bare = sessionDetails({ source: 'codex', sessionId: 's', machine: 'm', path: 'p', size: NaN }, { now }).split('\n')
  assert.deepEqual([bare[0], bare.includes('Project: unknown'), bare.some(line => line.startsWith('Messages')), bare.includes('Started: unknown')], ['(untitled session)', true, false, true])
})
