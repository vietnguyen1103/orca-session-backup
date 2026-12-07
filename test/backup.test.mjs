import { test } from 'node:test'
import assert from 'node:assert/strict'
import { syncBackup } from '../src/backup.mjs'
test('rejects invalid repository before running git', async () => {
  await assert.rejects(syncBackup({ repository: '../other', machine: 'test' }), /owner\/repo/)
})
test('rejects unsafe machine names before running git', async () => {
  await assert.rejects(syncBackup({ repository: 'owner/repo', machine: '../other' }), /machine name/)
})
