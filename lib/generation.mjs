// The in-flight answer registry.
//
// A popup round is a streamed model call the browser watches by polling. Nothing
// about that needs HTTP, cordis, the LLM service or storage — so this module
// takes an `invoke` that yields chunks and a `commit` that persists the finished
// text, and owns only the parts that are easy to get wrong:
//
//   * ONE job per span. Pressing send twice, or a retry racing the original,
//     must not open a second provider call; a second `start` for a running key
//     returns the running job instead.
//   * A CONCURRENCY CAP, so a reader who opens five popups cannot open five
//     provider calls at once.
//   * COMMIT-BEFORE-DONE. A job is `done` only once its round is durably stored.
//     If storage refuses, the text is kept and the job reports `failed`, so a
//     reader sees what was generated and knows it was not saved — the alternative
//     (reporting success on a lost write) silently loses the one thing the reader
//     wanted.
//   * ABORT DISCARDS. Closing the popup mid-answer aborts and persists nothing;
//     a round exists only once it completed.
//
// This is deliberately NOT a durable queue. A job lives in memory and is swept
// once settled; a host restart loses in-flight answers and nothing else, because
// every completed round is already in the domain table.

import { readFinish, readUsage } from './llm-call.mjs'

/** How many answers may generate at once. */
export const MAX_CONCURRENT = 3

/** How long a settled job stays readable, so a late poll still finds its outcome. */
export const JOB_TTL_MS = 10 * 60 * 1000

/** A job that will not change again. */
export const TERMINAL_STATUSES = Object.freeze(['done', 'failed', 'aborted'])

/**
 * Build the registry.
 *
 * @param deps - optional collaborators.
 * @param deps.now - clock, injectable for tests.
 * @param deps.maxConcurrent - the cap.
 * @param deps.ttl - how long a settled job is retained.
 * @param deps.newId - job id generator.
 * @returns the registry surface.
 */
export function createGenerationManager({
  now = () => Date.now(),
  maxConcurrent = MAX_CONCURRENT,
  ttl = JOB_TTL_MS,
  newId,
} = {}) {
  const jobs = new Map()
  let counter = 0
  const mintId = newId ?? (() => `g-${(counter += 1).toString(36)}-${now().toString(36)}`)

  const messageOf = (error) => String(error?.message ?? error)

  /** Drop settled jobs past their retention window. */
  const sweep = () => {
    const cutoff = now() - ttl
    for (const [id, job] of jobs) {
      if (job.settledAt !== null && job.settledAt <= cutoff) jobs.delete(id)
    }
  }

  const runningCount = () => {
    let count = 0
    for (const job of jobs.values()) if (job.status === 'running') count += 1
    return count
  }

  const findRunning = (sessionId, key) => {
    for (const job of jobs.values()) {
      if (job.status === 'running' && job.sessionId === sessionId && job.key === key) return job
    }
    return undefined
  }

  /** Settle a job as failed, keeping whatever text arrived. */
  const fail = (job, message) => {
    job.status = 'failed'
    job.error = message
    job.settledAt = now()
  }

  /**
   * Run one job to settlement. Never rejects: every outcome is a status.
   *
   * @param job - the job record.
   * @param invoke - `(signal) => AsyncIterable<StreamChunk>`.
   * @param commit - `(text) => Promise<{ annotationId, roundSeq }>`.
   */
  const run = async (job, invoke, commit) => {
    let finish
    try {
      for await (const chunk of invoke(job.controller.signal)) {
        if (chunk?.type === 'text-delta') job.text += chunk.text
        else if (chunk?.type === 'finish') finish = chunk.reason
        else if (chunk?.type === 'usage') {
          // Captured as it arrives, not read off the terminal state: polling is how
          // the popup learns anything, and a usage chunk a late read missed would
          // simply vanish. An unreadable one is ignored rather than zeroed.
          const usage = readUsage(chunk.usage)
          if (usage !== null) job.usage = usage
        }
      }
    } catch (error) {
      // An abort surfaces here as a rejection from most providers, so the
      // already-recorded status decides, not the exception's shape.
      if (job.status === 'aborted') {
        job.settledAt = now()
        return
      }
      fail(job, messageOf(error))
      return
    }

    if (job.status === 'aborted') {
      job.settledAt = now()
      return
    }

    const outcome = readFinish(finish)

    if (!outcome.ok) {
      if (outcome.aborted) {
        job.status = 'aborted'
        job.settledAt = now()
        return
      }
      fail(job, outcome.message)
      return
    }

    job.truncated = outcome.truncated

    if (job.text.trim() === '') {
      fail(job, 'the model returned no text')
      return
    }

    try {
      // The usage travels with the text: what a round cost belongs to that round,
      // and the handler stores both in one write.
      const stored = await commit(job.text, job.usage)
      job.annotationId = stored?.annotationId ?? null
      job.roundSeq = stored?.roundSeq ?? null
    } catch (error) {
      // The text stays readable; the status says it was not saved.
      fail(job, `the answer could not be saved: ${messageOf(error)}`)
      return
    }

    job.status = 'done'
    job.settledAt = now()
  }

  return {
    /**
     * Start one answer, or return the one already running for this span.
     *
     * @param input - `{ sessionId, key, invoke, commit }`.
     * @returns `{ jobId, joined, status }`.
     * @throws when the concurrency cap is already reached.
     */
    start({ sessionId, key, invoke, commit }) {
      sweep()

      const joined = findRunning(sessionId, key)
      if (joined !== undefined) return { jobId: joined.id, joined: true, status: joined.status }

      if (runningCount() >= maxConcurrent) {
        const error = new Error(`最多同时生成 ${maxConcurrent} 个回答，请等其中一个结束`)
        error.code = 'CONCURRENCY_LIMIT'
        throw error
      }

      const job = {
        id: mintId(),
        sessionId,
        key,
        text: '',
        status: 'running',
        error: null,
        truncated: false,
        /** Counts the provider reported for this call, or null when it reported none. */
        usage: null,
        annotationId: null,
        roundSeq: null,
        startedAt: now(),
        settledAt: null,
        controller: new AbortController(),
      }
      jobs.set(job.id, job)
      // Deliberately not awaited: the caller gets a job id immediately and
      // watches progress by polling. `run` converts every outcome into a status,
      // so this promise never rejects.
      void run(job, invoke, commit)
      return { jobId: job.id, joined: false, status: job.status }
    },

    /**
     * Read one job's progress.
     *
     * The whole text comes back on every poll rather than a delta from a cursor.
     * One mechanism, not two: an answer is capped at a few kilobytes, so a delta
     * would save nothing worth the extra state a client has to keep in sync — and
     * returning the text means a client that lost a response reconciles by
     * assignment instead of by concatenation.
     *
     * @param input - `{ jobId }`.
     * @returns the job's public state.
     * @throws when the job is unknown or has been swept.
     */
    poll({ jobId }) {
      sweep()
      const job = jobs.get(jobId)
      if (job === undefined) {
        const error = new Error('这个提问已经不在跟踪中了')
        error.code = 'UNKNOWN_JOB'
        throw error
      }
      return {
        jobId: job.id,
        // Returned so the endpoint layer can refuse a poll from a different
        // session without a second registry lookup.
        sessionId: job.sessionId,
        status: job.status,
        text: job.text,
        error: job.error,
        truncated: job.truncated,
        usage: job.usage,
        annotationId: job.annotationId,
        roundSeq: job.roundSeq,
      }
    },

    /**
     * Stop one job. Nothing is persisted, because nothing completed.
     *
     * @param input - `{ jobId }`.
     * @returns `{ jobId, status }`.
     * @throws when the job is unknown.
     */
    abort({ jobId }) {
      const job = jobs.get(jobId)
      if (job === undefined) {
        const error = new Error('这个提问已经不在跟踪中了')
        error.code = 'UNKNOWN_JOB'
        throw error
      }
      if (job.status === 'running') {
        // Recorded first so a rejection racing the abort cannot be read as failure.
        job.status = 'aborted'
        job.settledAt = now()
        job.controller.abort()
      }
      return { jobId: job.id, status: job.status }
    },

    /** Counts for the diagnostics card. */
    stats() {
      sweep()
      return { tracked: jobs.size, running: runningCount() }
    },

    /**
     * Abort everything. Called when the plugin disposes.
     *
     * Not optional housekeeping: an in-flight provider fetch holds a libuv
     * handle, and letting the process exit with one open is exactly how the
     * earlier `!(handle->flags & UV_HANDLE_CLOSING)` assertion happened.
     */
    dispose() {
      for (const job of jobs.values()) {
        if (job.status === 'running') {
          job.status = 'aborted'
          job.settledAt = now()
          job.controller.abort()
        }
      }
      jobs.clear()
    },
  }
}
