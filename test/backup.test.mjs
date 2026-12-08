import { test } from 'node:test'
import assert from 'node:assert/strict'
import { syncBackup } from '../src/backup.mjs'
import { idleMilliseconds, DEFAULT_IDLE_MINUTES } from '../src/sync.mjs'
test('rejects invalid repository before running git', async () => {
  await assert.rejects(syncBackup({ repository: '../other', machine: 'test' }), /owner\/repo/)
})
test('rejects unsafe machine names before running git', async () => {
  await assert.rejects(syncBackup({ repository: 'owner/repo', machine: '../other' }), /machine name/)
})
test('a local session is replaced after 5 idle minutes unless configured otherwise', () => {
  assert.equal(DEFAULT_IDLE_MINUTES, 5)
  assert.equal(idleMilliseconds({}), 5 * 60000)
  assert.equal(idleMilliseconds({ idleMinutes: '' }), 5 * 60000)
  assert.equal(idleMilliseconds({ idleMinutes: 30 }), 30 * 60000)
})
