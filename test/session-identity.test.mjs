import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sessionIdentity } from '../src/session-identity.mjs'

const jsonl = (...records) => Buffer.from(records.map(record => JSON.stringify(record)).join('\n') + '\n')

test('extracts Codex identity from metadata rather than another record id', () => {
  const bytes = jsonl({ type: 'response_item', payload: { id: 'item' } }, { type: 'session_meta', payload: { id: 'session-a' } })
  assert.deepEqual(sessionIdentity('codex', bytes), { source: 'codex', id: 'session-a' })
})

test('extracts Claude identity after records without an identifier', () => {
  const bytes = jsonl({ type: 'file-history-snapshot' }, { type: 'user', sessionId: 'session-b' }, { type: 'assistant', sessionId: 'session-b' })
  assert.deepEqual(sessionIdentity('claude', bytes), { source: 'claude', id: 'session-b' })
})

test('rejects ambiguous, missing and incomplete identities', () => {
  assert.equal(sessionIdentity('claude', jsonl({ sessionId: 'a' }, { sessionId: 'b' })), null)
  assert.equal(sessionIdentity('codex', jsonl({ type: 'response_item', payload: { id: 'item' } })), null)
  assert.equal(sessionIdentity('claude', Buffer.from('{"sessionId":"a"}')), null)
  assert.equal(sessionIdentity('claude', Buffer.from([255, 10])), null)
  assert.equal(sessionIdentity('claude', Buffer.from('{bad}\n')), null)
})
