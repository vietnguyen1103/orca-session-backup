// One operation at a time on the backup checkout. Requests wait their turn instead of failing with
// "already running". A job must never enqueue and await another job, or it waits for itself; jobs
// call the engine directly.
export function createJobQueue() {
  let tail = Promise.resolve(), pending = 0, current = null
  return {
    run(name, job) {
      pending++
      const result = tail.then(async () => {
        current = name
        try { return await job() } finally { current = null; pending-- }
      })
      tail = result.catch(() => {})
      return result
    },
    get busy() { return pending > 0 },
    get current() { return current },
    get pending() { return pending }
  }
}
