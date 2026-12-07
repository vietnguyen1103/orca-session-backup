import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planSessionImports } from '../src/reconcile-sessions.mjs'
import { sessionIdentity, sessionIdentityHash } from '../src/session-identity.mjs'

const head = '{"type":"session_meta","payload":{"id":"session-a"}}\n'
const item = (path, tail = '', local = false) => ({ path, local, source: 'codex', bytes: Buffer.from(head + tail) })

test('chooses the longest compatible remote snapshot for a missing session', () => {
  const plan = planSessionImports([item('a'), item('b', '{"x":1}\n')])
  assert.deepEqual(plan.imports.map(x => x.path), ['b'])
  assert.deepEqual(plan.conflicts, [])
})

test('does not import a divergent remote branch or overwrite a local session', () => {
  const a = item('a', '{"x":1}\n'), b = item('b', '{"x":2}\n')
  assert.equal(planSessionImports([a, b]).conflicts.length, 1)
  assert.equal(planSessionImports([item('local', '', true), a]).deferred.length, 1)
  assert.equal(planSessionImports([item('local', '{"x":1}\n', true), b]).conflicts.length, 1)
})

test('defers ambiguous local identities and honors identity exclusions', () => {
  const remote = item('a')
  const unknown = { path: 'local', local: true, source: 'codex', bytes: Buffer.from('{') }
  assert.equal(planSessionImports([remote, unknown]).deferred.length, 1)
  const hash = sessionIdentityHash(sessionIdentity(remote.source, remote.bytes))
  assert.equal(planSessionImports([remote], [hash]).imports.length, 0)
})
