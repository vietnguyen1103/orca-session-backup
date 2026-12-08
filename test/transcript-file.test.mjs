import { test } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { decodeTranscript, encodeLike, isTranscriptName } from '../src/transcript-file.mjs'
import { conflictPathFor, stripConflictSuffix, parseBackupPath } from '../src/backup-paths.mjs'

const content = Buffer.from('{"type":"session_meta","payload":{"id":"a"}}\n{"x":1}\n')

test('round-trips compressed transcripts and leaves plain ones as they are', () => {
  const compressed = encodeLike(content, 'rollout.jsonl.zst')
  assert.notDeepEqual(compressed, content)
  assert.deepEqual(decodeTranscript(compressed, 'rollout.jsonl.zst'), content)
  assert.equal(encodeLike(content, 'rollout.jsonl'), content)
  assert.equal(decodeTranscript(content, 'rollout.jsonl'), content)
  assert.ok(isTranscriptName('a.jsonl') && isTranscriptName('a.jsonl.zst') && !isTranscriptName('a.json'))
})

test('a corrupt or oversized compressed transcript is unidentifiable', () => {
  assert.equal(decodeTranscript(Buffer.from('not zstd'), 'a.jsonl.zst'), null)
  const big = zlib.zstdCompressSync(Buffer.alloc(4096, 'a'))
  assert.equal(decodeTranscript(big, 'a.jsonl.zst', { maxBytes: 1024 }), null)
  assert.equal(decodeTranscript(big, 'a.jsonl.zst', { maxBytes: 8192 }).length, 4096)
})

test('conflict copies keep the transcript extension', () => {
  const digest = 'a'.repeat(64)
  assert.equal(conflictPathFor('machines/m/codex/sessions/x.jsonl.zst', digest), `machines/m/codex/sessions/x.conflict-${digest}.jsonl.zst`)
  assert.equal(stripConflictSuffix(`machines/m/codex/sessions/x.conflict-${digest}.jsonl.zst`), 'machines/m/codex/sessions/x.jsonl.zst')
  assert.equal(stripConflictSuffix(`machines/m/codex/sessions/x.conflict-${digest}.jsonl`), 'machines/m/codex/sessions/x.jsonl')
  assert.deepEqual(parseBackupPath('machines/m/codex/archived_sessions/x.jsonl.zst'), { machine: 'm', source: 'codex', folder: 'archived_sessions', rest: 'x.jsonl.zst' })
  assert.equal(parseBackupPath('machines/m/codex/sessions/../x.jsonl'), null)
})
