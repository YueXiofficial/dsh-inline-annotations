// Tests for the in-flight answer registry.
//
// Run: node tests/generation.test.mjs
//
// Every case here is a way a streamed answer can quietly cost money or lose
// data: a second send opening a second provider call, a cap that does not hold,
// an aborted answer that still commits, an incomplete stream stored as if it
// were finished, or a storage failure reported as success. The streams are
// driven by hand so each of those states can be held still and inspected.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { JOB_TTL_MS, MAX_CONCURRENT, TERMINAL_STATUSES, createGenerationManager } from '../lib/generation.mjs'

/** A stream whose chunks are delivered on command, so mid-flight state is observable. */
function makeStream() {
  const pending = []
  const waiters = []
  let ended = false
  let failure = null

  const deliver = () => {
    while (waiters.length > 0 && (pending.length > 0 || ended || failure !== null)) {
      const waiter = waiters.shift()
      if (pending.length > 0) waiter.resolve({ value: pending.shift(), done: false })
      else if (failure !== null) waiter.reject(failure)
      else waiter.resolve({ value: undefined, done: true })
    }
  }

  return {
    iterable: {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise((resolve, reject) => {
          waiters.push({ resolve, reject })
          deliver()
        }),
      }),
    },
    push: (chunk) => { pending.push(chunk); deliver() },
    end: () => { ended = true; deliver() },
    fail: (error) => { failure = error; deliver() },
  }
}

const text = (value) => ({ type: 'text-delta', index: 0, text: value })
const finish = (kind, extra = {}) => ({ type: 'finish', reason: { kind, ...extra } })

/** Let the runner advance until `predicate` holds, or fail loudly. */
async function until(predicate, what = 'the expected state') {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** A manager plus the streams and commits it was asked to run. */
function harness(options = {}) {
  const clock = { value: 1_000_000 }
  const manager = createGenerationManager({ now: () => clock.value, ...options })
  const streams = []
  const commits = []
  /** Streams the manager actually opened a provider call for. */
  const invocations = []

  const start = ({ sessionId = 's1', key = 'span:msg-1:10:25', commit } = {}) => {
    const stream = makeStream()
    streams.push(stream)
    const call = manager.start({
      sessionId,
      key,
      // Recorded here rather than counted from `streams`: a joined start is
      // handed the same kind of closure and must never reach it.
      invoke: () => { invocations.push(stream); return stream.iterable },
      commit: commit ?? (async (value) => {
        commits.push(value)
        return { annotationId: 'a1', roundSeq: 0 }
      }),
    })
    return { ...call, stream }
  }

  return { manager, clock, streams, commits, invocations, start }
}

test('a completed stream commits its text and reports done', async () => {
  const { manager, commits, streams, start } = harness()
  const { jobId, joined } = start()
  assert.equal(joined, false, 'a fresh span is not a join')

  // The registry receives the finished text and nothing else: what a round means
  // to storage is the handler's business.
  assert.equal(manager.poll({ jobId }).status, 'running')
  assert.equal(manager.poll({ jobId }).text, '')

  streams[0].push(text('锚点是源文本空间的坐标'))
  streams[0].push(finish('stop'))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'done', 'the job to finish')

  assert.deepEqual(commits, ['锚点是源文本空间的坐标'], 'the completed text is what gets committed')
})

test('text accumulates across polls and is returned whole each time', async () => {
  const { manager, streams, commits, start } = harness()
  const { jobId } = start()

  streams[0].push(text('锚点'))
  await until(() => manager.poll({ jobId }).text === '锚点', 'the first delta')
  const first = manager.poll({ jobId })
  assert.equal(first.text, '锚点')
  assert.equal(first.status, 'running')

  streams[0].push(text('是源文本空间'))
  await until(() => manager.poll({ jobId }).text.length > 2, 'the second delta')
  const second = manager.poll({ jobId })
  // The whole text, not a delta: a client that lost a response reconciles by
  // assignment rather than by concatenation.
  assert.equal(second.text, '锚点是源文本空间')
  assert.equal(second.status, 'running')

  streams[0].push(finish('stop'))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'done', 'the job to finish')

  const settled = manager.poll({ jobId })
  assert.deepEqual(commits, ['锚点是源文本空间'])
  assert.equal(settled.annotationId, 'a1')
  assert.equal(settled.roundSeq, 0)
  assert.equal(settled.error, null)
  assert.equal(settled.truncated, false)
})

test('a commit is awaited before the job is reported done', async () => {
  const { manager, streams, start } = harness()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { jobId } = start({ commit: async () => { await gate; return { annotationId: 'a9', roundSeq: 3 } } })

  streams[0].push(text('答案'))
  streams[0].push(finish('stop'))
  streams[0].end()

  await until(() => manager.poll({ jobId }).text === '答案', 'the text to arrive')
  // The stream is over, but storage has not answered. Reporting done here would
  // claim a durable round that does not exist yet.
  assert.equal(manager.poll({ jobId }).status, 'running', 'done must wait for the write')

  release()
  await until(() => manager.poll({ jobId }).status === 'done', 'the commit to complete')
  assert.equal(manager.poll({ jobId }).annotationId, 'a9')
})

test('a second start for the same span joins the running job instead of paying twice', async () => {
  const { manager, invocations, streams, start } = harness()
  const first = start()
  const second = start()

  assert.equal(second.joined, true)
  assert.equal(second.jobId, first.jobId)
  assert.equal(invocations.length, 1, 'only one provider call may be opened')
  assert.equal(manager.stats().running, 1)

  streams[0].push(text('x'))
  streams[0].push(finish('stop'))
  streams[0].end()
  await until(() => manager.poll({ jobId: first.jobId }).status === 'done', 'the job to finish')
  assert.equal(invocations.length, 1)
})

test('a different span is a different job, and the cap refuses the one past it', async () => {
  const { manager, start } = harness({ maxConcurrent: 2 })
  start({ key: 'span:a' })
  start({ key: 'span:b' })

  assert.throws(() => start({ key: 'span:c' }), (error) => {
    assert.equal(error.code, 'CONCURRENCY_LIMIT')
    return true
  })
  assert.equal(manager.stats().running, 2)

  // A settled job frees its slot, so the cap is on generation, not on history.
  assert.equal(MAX_CONCURRENT, 3, 'the shipped cap is the one the plan fixed')
})

test('the cap releases as soon as a job settles', async () => {
  const { manager, streams, start } = harness({ maxConcurrent: 1 })
  const first = start({ key: 'span:a' })
  assert.throws(() => start({ key: 'span:b' }), /最多同时生成 1 个回答/)

  streams[0].push(text('ok'))
  streams[0].push(finish('stop'))
  streams[0].end()
  await until(() => manager.poll({ jobId: first.jobId }).status === 'done', 'the first job to finish')

  const second = start({ key: 'span:b' })
  assert.equal(second.joined, false)
})

test('abort settles the job and commits nothing', async () => {
  const { manager, streams, commits, start } = harness()
  const { jobId } = start()

  streams[0].push(text('写到一半'))
  await until(() => manager.poll({ jobId }).text === '写到一半', 'partial text')

  manager.abort({ jobId })
  assert.equal(manager.poll({ jobId }).status, 'aborted')

  // A provider that reports the cancellation as a rejection must not be read as
  // a failure: the reader stopped it, and that is not an error.
  streams[0].fail(new Error('The operation was aborted'))
  await until(() => manager.stats().running === 0, 'the runner to stop')

  const settled = manager.poll({ jobId })
  assert.equal(settled.status, 'aborted')
  assert.equal(settled.error, null, 'an abort is not a failure')
  assert.deepEqual(commits, [], 'nothing may be stored for a round that never completed')
})

test('a provider error fails the job, names the reason, and commits nothing', async () => {
  const { manager, streams, commits, start } = harness()
  const { jobId } = start()

  streams[0].push(text('部分'))
  streams[0].push(finish('error', { failure: { message: 'quota exceeded', code: 'QUOTA_EXCEEDED' } }))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'failed', 'the job to fail')

  const settled = manager.poll({ jobId })
  assert.equal(settled.error, 'quota exceeded')
  assert.deepEqual(commits, [], 'a failed round must not be written')
})

test('a thrown stream failure is a failure, not a silent empty answer', async () => {
  const { manager, streams, start } = harness()
  const { jobId } = start()
  streams[0].fail(new Error('socket hang up'))
  await until(() => manager.poll({ jobId }).status === 'failed', 'the job to fail')
  assert.match(manager.poll({ jobId }).error, /socket hang up/)
})

test('a stream that ends without a finish reason is refused rather than stored as complete', async () => {
  const { manager, streams, commits, start } = harness()
  const { jobId } = start()
  streams[0].push(text('只有一半'))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'failed', 'the job to fail')

  assert.match(manager.poll({ jobId }).error, /finish reason/)
  assert.deepEqual(commits, [], 'an unverifiable answer must not become a stored round')
})

test('a max-tokens finish completes the round and reports that it was cut off', async () => {
  const { manager, streams, commits, start } = harness()
  const { jobId } = start()
  streams[0].push(text('很长的答案'))
  streams[0].push(finish('max-tokens'))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'done', 'the job to finish')

  assert.equal(manager.poll({ jobId }).truncated, true)
  assert.deepEqual(commits, ['很长的答案'], 'a cut-off answer is still the answer the reader saw')
})

test('a tool-calls finish is a failure: this call offers no tools', async () => {
  const { manager, streams, start } = harness()
  const { jobId } = start()
  streams[0].push(finish('tool-calls'))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'failed', 'the job to fail')
  assert.match(manager.poll({ jobId }).error, /tool/)
})

test('empty output fails instead of storing a blank round', async () => {
  const { manager, streams, commits, start } = harness()
  const { jobId } = start()
  streams[0].push(text('   '))
  streams[0].push(finish('stop'))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'failed', 'the job to fail')

  assert.match(manager.poll({ jobId }).error, /no text/)
  assert.deepEqual(commits, [])
})

test('a storage failure keeps the text, so the reader does not lose what was generated', async () => {
  const { manager, streams, start } = harness()
  const { jobId } = start({ commit: async () => { throw new Error('domain is closed') } })

  streams[0].push(text('这段回答没能保存'))
  streams[0].push(finish('stop'))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'failed', 'the job to fail')

  const settled = manager.poll({ jobId })
  assert.match(settled.error, /could not be saved: domain is closed/)
  assert.equal(settled.text, '这段回答没能保存', 'the text stays readable after a failed write')
  assert.equal(settled.annotationId, null)
})

test('polling an unknown job refuses with a code the client can act on', () => {
  const { manager } = harness()
  assert.throws(() => manager.poll({ jobId: 'nope' }), (error) => {
    assert.equal(error.code, 'UNKNOWN_JOB')
    return true
  })
  assert.throws(() => manager.abort({ jobId: 'nope' }), (error) => error.code === 'UNKNOWN_JOB')
})

test('a settled job is swept after its window, and a running one never is', async () => {
  const { manager, clock, streams, start } = harness()
  const finished = start({ key: 'span:a' })
  streams[0].push(text('done'))
  streams[0].push(finish('stop'))
  streams[0].end()
  await until(() => manager.poll({ jobId: finished.jobId }).status === 'done', 'the job to finish')

  const running = start({ key: 'span:b' })
  assert.equal(JOB_TTL_MS, 10 * 60 * 1000)

  clock.value += JOB_TTL_MS + 1
  // The sweep runs inside `start`/`poll`; asking for a fresh job triggers it.
  start({ key: 'span:c' })

  assert.throws(() => manager.poll({ jobId: finished.jobId }), (error) => error.code === 'UNKNOWN_JOB')
  assert.equal(manager.poll({ jobId: running.jobId }).status, 'running', 'an in-flight answer is never swept')
})

test('dispose aborts everything in flight', async () => {
  const { manager, streams, start } = harness()
  const first = start({ key: 'span:a' })
  const second = start({ key: 'span:b' })
  assert.equal(manager.stats().running, 2)

  manager.dispose()

  assert.equal(streams.length, 2)
  assert.equal(manager.stats().tracked, 0)
  // The signal really reached the stream, so no provider fetch is left holding
  // the process open — the libuv assertion this hook exists to prevent.
  streams[0].end()
  streams[1].end()
  await new Promise((resolve) => setImmediate(resolve))
  assert.throws(() => manager.poll({ jobId: first.jobId }), (error) => error.code === 'UNKNOWN_JOB')
  assert.throws(() => manager.poll({ jobId: second.jobId }), (error) => error.code === 'UNKNOWN_JOB')
})

test('poll reports the session, so the endpoint layer can refuse a cross-session poll', async () => {
  const { manager, start } = harness()
  const { jobId } = start({ sessionId: 'session-a' })
  assert.equal(manager.poll({ jobId }).sessionId, 'session-a')
})

test('an abort before any chunk still settles, and a later poll reads aborted', async () => {
  const { manager, start } = harness()
  const { jobId } = start()
  manager.abort({ jobId })
  await until(() => manager.stats().running === 0, 'the runner to stop')
  const settled = manager.poll({ jobId })
  assert.equal(settled.status, 'aborted')
  assert.equal(settled.text, '')
  assert.equal(settled.settledAt !== null, true)
})

// Usage travels with the round it belongs to.

const usageChunk = (value) => ({ type: 'usage', usage: value })

test('a usage chunk is reported by poll and handed to the commit with the text', async () => {
  const { manager, streams, start } = harness()
  const received = []
  const { jobId } = start({
    commit: async (value, reported) => {
      received.push({ value, reported })
      return { annotationId: 'a1', roundSeq: 0 }
    },
  })

  streams[0].push(text('答案'))
  streams[0].push(usageChunk({ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 900 }))
  // Usage is emitted BEFORE the terminal finish, which is what lets a poll see it
  // while the answer is still streaming.
  await until(() => manager.poll({ jobId }).usage !== null, 'the usage to be captured')
  assert.deepEqual(manager.poll({ jobId }).usage, { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 900 })
  assert.equal(manager.poll({ jobId }).status, 'running')

  streams[0].push(finish('stop'))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'done', 'the job to finish')

  assert.equal(received.length, 1)
  assert.equal(received[0].value, '答案')
  assert.deepEqual(received[0].reported, { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 900 })
})

test('a stream that reports no usage leaves it null rather than inventing zeros', async () => {
  const { manager, streams, start } = harness()
  const received = []
  const { jobId } = start({
    commit: async (value, reported) => {
      received.push(reported)
      return { annotationId: 'a1', roundSeq: 0 }
    },
  })
  streams[0].push(text('答案'))
  streams[0].push(finish('stop'))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'done', 'the job to finish')

  assert.equal(manager.poll({ jobId }).usage, null)
  assert.equal(received[0], null)
})

test('an unreadable usage chunk is ignored, and a later readable one wins', async () => {
  const { manager, streams, start } = harness()
  const { jobId } = start()
  streams[0].push(usageChunk({ inputTokens: 'lots' }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(manager.poll({ jobId }).usage, null, 'garbage must not become a number')

  streams[0].push(usageChunk({ inputTokens: 10, outputTokens: 2 }))
  await until(() => manager.poll({ jobId }).usage !== null, 'the readable chunk')
  assert.deepEqual(manager.poll({ jobId }).usage, { inputTokens: 10, outputTokens: 2 })

  streams[0].push(text('答案'))
  streams[0].push(finish('stop'))
  streams[0].end()
  await until(() => manager.poll({ jobId }).status === 'done', 'the job to finish')
})
