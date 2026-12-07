import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findSessionConflicts } from '../src/session-conflicts.mjs'

const base = '{"type":"session_meta","payload":{"id":"session"}}\n'
const snapshot = (path, tail, source = 'codex') => ({ path, source, bytes: Buffer.from(base + tail) })

test('finds divergent maximal branches across paths and archives', () => {
  const versions = [snapshot('machine-a/sessions/a', ''), snapshot('machine-b/archived/a', '{"x":1}\n'), snapshot('machine-c/sessions/a', '{"x":2}\n')]
  const conflicts = findSessionConflicts(versions)
  assert.equal(conflicts.length, 1)
  assert.deepEqual(conflicts[0].branches.map(x => x.path).sort(), ['machine-b/archived/a', 'machine-c/sessions/a'])
})

test('does not treat prefixes, duplicates or different identities as conflicts', () => {
  const versions = [snapshot('a', ''), snapshot('b', '{"x":1}\n'), snapshot('c', '{"x":1}\n'), { path: 'd', source: 'claude', bytes: Buffer.from('{"sessionId":"session"}\n') }]
  assert.deepEqual(findSessionConflicts(versions), [])
})

test('ignores incomplete and ambiguous session snapshots', () => {
  assert.deepEqual(findSessionConflicts([snapshot('a', ''), snapshot('b', '{"x":'), { path: 'c', source: 'claude', bytes: Buffer.from('{"sessionId":"a"}\n{"sessionId":"b"}\n') }]), [])
})
