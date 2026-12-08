import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { planSessionImports } from '../src/reconcile-sessions.mjs'
import { sessionIdentity, sessionIdentityHash } from '../src/session-identity.mjs'

const head = '{"type":"session_meta","payload":{"id":"session-a"}}\n'
const item = (path, tail = '', local = false) => ({ path, local, source: 'codex', bytes: Buffer.from(head + tail) })

test('chooses the longest compatible remote snapshot for a missing session', () => {
  const plan = planSessionImports([item('a'), item('b', '{"x":1}\n')])
  assert.deepEqual(plan.imports.map(x => x.path), ['b'])
  assert.deepEqual(plan.conflicts, [])
})

test('does not import a divergent remote branch; plans extensions as updates', () => {
  const a = item('a', '{"x":1}\n'), b = item('b', '{"x":2}\n')
  assert.equal(planSessionImports([a, b]).conflicts.length, 1)
  assert.equal(planSessionImports([item('local', '', true), a]).updates.length, 1)
  assert.equal(planSessionImports([item('local', '{"x":1}\n', true), b]).conflicts.length, 1)
})

test('defers ambiguous local identities and honors identity exclusions', () => {
  const remote = item('a')
  const unknown = { path: 'local', local: true, source: 'codex', bytes: Buffer.from('{') }
  assert.equal(planSessionImports([remote, unknown]).deferred.length, 1)
  const hash = sessionIdentityHash(sessionIdentity(remote.source, remote.bytes))
  assert.equal(planSessionImports([remote], [hash]).imports.length, 0)
})

test('plans an update when a remote snapshot extends the only local copy', () => {
  const local = item('/home/local.jsonl', '', true), remote = item('machines/b/x.jsonl', '{"x":1}\n')
  const plan = planSessionImports([local, remote])
  assert.equal(plan.updates.length, 1)
  assert.equal(plan.updates[0].local, local)
  assert.equal(plan.updates[0].remote, remote)
  assert.equal(planSessionImports([local, item('/home/archived.jsonl', '', true), remote]).deferred.length, 1)
})

test('follows a resolved branch, including its later extensions', () => {
  const a = item('machines/a/x.jsonl', '{"x":1}\n'), b = item('machines/b/x.jsonl', '{"x":2}\n')
  const chosen = { sha256: createHash('sha256').update(a.bytes).digest('hex'), size: a.bytes.length }
  const hash = sessionIdentityHash(sessionIdentity('codex', a.bytes))
  const localB = { ...b, path: '/home/x.jsonl', local: true }
  const plan = planSessionImports([localB, a, b], [], { [hash]: chosen })
  assert.equal(plan.conflicts.length, 0)
  assert.equal(plan.updates[0].remote, a)
  const extended = item('machines/a/x.jsonl', '{"x":1}\n{"y":1}\n')
  assert.equal(planSessionImports([extended, b], [], { [hash]: chosen }).imports[0], extended)
  const fork = item('machines/c/x.jsonl', '{"x":1}\n{"y":2}\n')
  assert.equal(planSessionImports([extended, fork], [], { [hash]: chosen }).conflicts.length, 1)
  const localA = { ...extended, path: '/home/x.jsonl', local: true }
  const settled = planSessionImports([localA, a, b], [], { [hash]: chosen })
  assert.equal(settled.updates.length + settled.conflicts.length + settled.imports.length, 0)
})

import { findDeletedLocally, localSessionStates } from '../src/reconcile-sessions.mjs'
const codex = (path, id, tail = '', local = false) => ({ path, local, source: 'codex', bytes: Buffer.from(`{"type":"session_meta","payload":{"id":"${id}"}}\n${tail}`) })

test('a session deleted on this machine is not imported or updated', () => {
  const own = [codex('machines/me/codex/sessions/a.jsonl', 'a')]
  const remote = codex('machines/b/codex/sessions/a.jsonl', 'a', '{"x":1}\n')
  const deleted = findDeletedLocally(own, [], new Set(['codex']))
  assert.deepEqual([...deleted.values()].map(entry => entry.sessionId), ['a'])
  const plan = planSessionImports([remote], [], {}, new Set(deleted.keys()))
  assert.equal(plan.imports.length + plan.updates.length + plan.conflicts.length, 0)
})

test('archiving and compression are not deletions', () => {
  const own = [codex('machines/me/codex/sessions/a.jsonl', 'a')]
  const archived = codex('/home/.codex/archived_sessions/a.jsonl.zst', 'a', '', true)
  assert.equal(findDeletedLocally(own, [archived], new Set(['codex'])).size, 0)
})

test('a missing source folder or an unidentifiable local file is never a deletion', () => {
  const own = [codex('machines/me/codex/sessions/a.jsonl', 'a')]
  assert.equal(findDeletedLocally(own, [], new Set(['claude'])).size, 0)
  const broken = { path: '/home/.codex/sessions/b.jsonl', local: true, source: 'codex', bytes: Buffer.from('{') }
  assert.equal(findDeletedLocally(own, [broken], new Set(['codex'])).size, 0)
})

test('the import ledger marks sessions imported here and deleted before their first backup', () => {
  const hash = sessionIdentityHash({ source: 'codex', id: 'a' })
  const deleted = findDeletedLocally([], [], new Set(['codex']), { [hash]: { source: 'codex', sessionId: 'a' } })
  assert.deepEqual([...deleted.keys()], [hash])
})

test('local state per session', () => {
  const local = [codex('/l/a.jsonl', 'a', '{"x":1}\n', true), codex('/l/b.jsonl', 'b', '', true), codex('/l/c.jsonl', 'c', '', true)]
  const backups = [codex('machines/x/a.jsonl', 'a', '{"x":1}\n'), codex('machines/x/b.jsonl', 'b', '{"y":1}\n'), codex('machines/x/c.jsonl', 'c', '{"y":1}\n'), codex('machines/z/c.jsonl', 'c', '{"y":2}\n'), codex('machines/x/d.jsonl', 'd')]
  const states = localSessionStates(local, backups)
  const of = id => states[sessionIdentityHash({ source: 'codex', id })].state
  assert.deepEqual(['a', 'b', 'c', 'd'].map(of), ['identical', 'remote-newer', 'conflict', 'only-remote'])
})
