import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createJobQueue } from '../src/job-queue.mjs'

test('runs concurrent requests one at a time, in order, without refusing any', async () => {
  const queue = createJobQueue(), order = []
  const slow = queue.run('sync', async () => { order.push('sync start'); await new Promise(resolve => setTimeout(resolve, 20)); order.push('sync end'); return 1 })
  assert.equal(queue.busy, true)
  const list = queue.run('list', async () => { order.push('list'); return 2 })
  const failing = queue.run('delete', async () => { throw new Error('boom') })
  const after = queue.run('preview', async () => 3)
  assert.deepEqual(await Promise.all([slow, list]), [1, 2])
  await assert.rejects(failing, /boom/)
  assert.equal(await after, 3)
  assert.deepEqual(order, ['sync start', 'sync end', 'list'])
  assert.equal(queue.busy, false)
})

test('a job that resolves and then syncs calls the sync directly and completes', async () => {
  const queue = createJobQueue()
  const runSync = async () => 'synced'
  const result = await queue.run('conflicts.resolve', async () => ({ chosen: true, status: await runSync() }))
  assert.deepEqual(result, { chosen: true, status: 'synced' })
})
