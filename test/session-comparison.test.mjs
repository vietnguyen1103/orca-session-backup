import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareSnapshots } from '../src/session-comparison.mjs'
const b = s => Buffer.from(s)
test('compares unchanged and strictly extending snapshots', () => {
  assert.equal(compareSnapshots(b('{}\n'), b('{}\n')), 'identical')
  assert.equal(compareSnapshots(b('{}\n'), b('{}\n{"x":1}\n')), 'remote-extends-local')
  assert.equal(compareSnapshots(b('{}\n{"x":1}\n'), b('{}\n')), 'local-extends-remote')
})
test('keeps divergent transcripts separate', () => {
  assert.equal(compareSnapshots(b('{}\n{"x":1}\n'), b('{}\n{"x":2}\n')), 'conflict')
})
test('defers partial, malformed and invalid UTF-8 records', () => {
  assert.equal(compareSnapshots(b('{}\n'), b('{}\n{"x":')), 'incomplete')
  assert.equal(compareSnapshots(b('{}\n'), b('{}\n{bad}\n')), 'incomplete')
  assert.equal(compareSnapshots(b('{}\n'), Buffer.from([0xff, 10])), 'incomplete')
  assert.equal(compareSnapshots(b(''), b('{}\n')), 'remote-extends-local')
})
