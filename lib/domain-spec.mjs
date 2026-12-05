// Domain declaration and record algebra for stored annotations.
//
// Shape follows the harness's own sidecar precedent (`dsh-message-feedback`):
// ONE row per session, keyed by session id, with the items inside the row. That
// keeps whole-row replacement semantics, gives the browser exactly one read per
// session, and needs no join.
//
// Two things about the storage seam drive the code below, both read from the
// implementation rather than assumed:
//
//   * `defineDomain` only validates names/version and returns the spec; the
//     facility uses just `spec.name/tables/global`, `descriptorOf(spec)` and
//     `valueSchema.parse(raw)`.
//   * `KvTable.put()` does NOT validate. Schema parsing happens only on the load
//     path (`DomainFacility.open`). A record that cannot be parsed makes the
//     whole domain refuse to open on the next boot, so write-time correctness is
//     this plugin's responsibility — and the only safe way to guarantee write and
//     load agree is to validate with the very same schema object.

/** Domain name; must match the storage hub's unit-name rule (lowercase + underscore). */
export const DOMAIN_NAME = 'inline_annotations'
/** Domain layout version; bump when the row shape or its meaning changes. */
export const DOMAIN_VERSION = 0
/** The single table: one row per session id. */
export const SESSIONS_TABLE = 'sessions'

/** Anchor resolutions that are allowed to produce a stored annotation. */
export const STORABLE_RESOLUTIONS = Object.freeze(['resolved', 'degraded'])

/**
 * How long a tombstone is kept before it is removed outright.
 *
 * Deleting a thread leaves a tombstone so the history stays auditable, but a reader
 * who deletes one wants the space back rather than a permanent record of having had
 * one. The window is long enough that a mistaken delete is still visible in the file
 * for a working day, and short enough that it cannot grow without limit. Measured on
 * the live store before this existed: 42 tombstones held 38 KB of a 59 KB file — 64%
 * of it — while the two live annotations held 4 KB.
 *
 * `revokedAt` already carries the revocation instant in milliseconds, so this needs
 * no schema change and no migration.
 */
export const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Cross-field rules the shape alone cannot express.
 *
 * @param row - a shape-valid row.
 * @returns a list of human-readable problems; empty when the row is coherent.
 */
export function describeRowProblems(row) {
  const problems = []
  const seenIds = new Set()
  for (const [index, annotation] of row.annotations.entries()) {
    if (seenIds.has(annotation.id)) problems.push(`duplicate annotation id "${annotation.id}" at index ${index}`)
    seenIds.add(annotation.id)

    if (annotation.seenRounds > annotation.rounds.length) {
      problems.push(`annotation "${annotation.id}" has seenRounds ${annotation.seenRounds} beyond its ${annotation.rounds.length} round(s)`)
    }

    annotation.rounds.forEach((round, position) => {
      if (round.seq !== position) problems.push(`annotation "${annotation.id}" round at index ${position} carries seq ${round.seq}; seq must equal its position`)
    })

    const { start, end } = annotation.anchor
    if ((start === null) !== (end === null)) {
      problems.push(`annotation "${annotation.id}" has half an offset range (start ${start}, end ${end})`)
    } else if (start !== null && end !== null && end <= start) {
      problems.push(`annotation "${annotation.id}" has an empty or inverted range (${start}..${end})`)
    }
  }
  return problems
}

/**
 * Build the domain spec plus the validators and pure transitions around it.
 *
 * `zod` and the two spec helpers are injected rather than imported so this module
 * stays testable without the storage seam mounted, and so the host half controls
 * where they come from (see `resolve-package.mjs`).
 *
 * @param deps - the resolved storage-domain surface.
 * @returns the spec, the row validator, and the record transitions.
 */
export function createDomainSpec({ z, defineDomain, domainTable }) {
  const int = z.number().int().min(0)
  const nullableInt = int.nullable()
  const nullableString = z.string().nullable()

  /**
   * What one round cost, as the provider reported it.
   *
   * Disjoint counts by the harness's own convention: `inputTokens` excludes the cached
   * share, which `cacheReadTokens` carries. The two optional fields are absent — not
   * zero — when the provider did not report them, because "not reported" and "none"
   * are different answers.
   */
  const usageSchema = z.object({
    inputTokens: int,
    outputTokens: int,
    cacheReadTokens: int.optional(),
    reasoningTokens: int.optional(),
  })

  const roundSchema = z.object({
    seq: int,
    userText: z.string(),
    assistantText: z.string(),
    provider: nullableString,
    model: nullableString,
    at: int,
    /**
     * OPTIONAL for the same load-bearing reason as `context`: every stored row is
     * parsed with this schema when the domain opens, so a required field would make
     * every round written before it existed unparseable and take the whole domain
     * down on the next boot.
     */
    usage: usageSchema.optional(),
  })

  const anchorSchema = z.object({
    quote: z.string().min(1),
    prefix: z.string(),
    suffix: z.string(),
    blockHash: z.string(),
    msgId: nullableString,
    start: nullableInt,
    end: nullableInt,
    occurrenceFromEnd: nullableInt,
    resolution: z.enum(['resolved', 'degraded', 'ambiguous', 'notfound']),
  })

  const annotationSchema = z.object({
    id: z.string().min(1),
    anchor: anchorSchema,
    /**
     * The enclosing paragraph the reader's popup was opened on, attached once.
     *
     * OPTIONAL, and that is load-bearing rather than tidy: `DomainFacility.open`
     * parses every stored row with this very schema, and a required field would
     * make a row written by an earlier version unparseable — which takes the
     * whole domain down on the next boot, including the rows that were fine.
     */
    context: z.string().optional(),
    /**
     * Whether `context` was supplied by the reader rather than captured from the page.
     *
     * Optional on purpose: every row written before this existed parses unchanged, and an
     * absent flag means "captured", which is what those rows are.
     */
    contextCustom: z.boolean().optional(),
    createdAt: int,
    provider: nullableString,
    model: nullableString,
    /** Rounds the reader has already seen; fewer than `rounds.length` means "unread". */
    seenRounds: int,
    revokedAt: nullableInt,
    rounds: z.array(roundSchema),
  })

  const rowShape = z.object({
    /** Lifecycle fence, mirroring the harness sidecar precedent. */
    session: z.object({ createdAt: int, cwd: z.string().optional() }),
    annotations: z.array(annotationSchema),
  })

  // One schema object, used for both write-time validation here and load-time
  // validation by the facility — the two cannot drift.
  const valueSchema = rowShape.refine((row) => describeRowProblems(row).length === 0, {
    message: 'annotation row violates a cross-field rule',
  })

  /**
   * Validate a row before it is handed to `KvTable.put`.
   *
   * @param row - the candidate row.
   * @returns the parsed row.
   * @throws when the shape or a cross-field rule fails, naming every problem.
   */
  const validateRow = (row) => {
    const parsed = rowShape.parse(row)
    const problems = describeRowProblems(parsed)
    if (problems.length > 0) throw new Error(`annotation row is not storable: ${problems.join('; ')}`)
    return parsed
  }

  const spec = defineDomain({
    name: DOMAIN_NAME,
    version: DOMAIN_VERSION,
    tables: { [SESSIONS_TABLE]: domainTable(valueSchema) },
  })

  /**
   * The id a new annotation on this span would receive.
   *
   * Derived from the span and the existing count rather than a random value, so
   * the same span created twice in the same millisecond cannot collide, and an id
   * stays readable in a log. Shared by both creation paths — the batch-1 `create`
   * endpoint and the first round of a popup — because two id schemes for one
   * record type is how a duplicate-key bug hides.
   *
   * @param row - the row the annotation would join.
   * @param anchor - the stored anchor.
   * @param createdAt - the creation time in milliseconds.
   * @returns the id.
   */
  const nextAnnotationId = (row, anchor, createdAt) =>
    `a-${anchor.blockHash}-${createdAt.toString(36)}-${row.annotations.length.toString(36)}`

  return {
    spec,
    schemas: { rowShape, valueSchema, annotationSchema, anchorSchema, roundSchema },
    validateRow,
    /** A row for a session that has no annotations yet. */
    emptyRow: (session) => validateRow({ session, annotations: [] }),
    nextAnnotationId,
    /**
     * Remove tombstones that have outlived their retention window.
     *
     * Called on the write path only. There is no timer and no background sweep: a
     * session that is never written again simply keeps whatever it had, and one that
     * is written pays a filter over its own annotations. That also means the purge
     * cannot fire while a reader is mid-thread, and cannot surprise anyone with a
     * write they did not cause.
     *
     * @param row - the current row.
     * @param options - `{ now, ttl }`, both injectable for tests.
     * @returns the same row when nothing expired, otherwise a new validated row.
     */
    purgeTombstones: (row, { now = Date.now(), ttl = TOMBSTONE_TTL_MS } = {}) => {
      const kept = row.annotations.filter((annotation) => annotation.revokedAt === null
        // A tombstone stamped in the future (a clock step backwards) counts as fresh:
        // purging it would be deleting a record on the strength of a wrong clock.
        || now - annotation.revokedAt < ttl)
      if (kept.length === row.annotations.length) return row
      return validateRow({ ...row, annotations: kept })
    },
    /**
     * Build one annotation record. Used when a span acquires its first round.
     *
     * @param input - `{ row, anchor, context, createdAt, provider, model }`.
     * @returns the record; the caller validates it as part of a row.
     */
    newAnnotation: ({ row, anchor, context, contextCustom, createdAt, provider, model }) => ({
      id: nextAnnotationId(row, anchor, createdAt),
      anchor,
      ...context === undefined || context === null ? {} : { context },
      ...contextCustom === true ? { contextCustom: true } : {},
      createdAt,
      provider,
      model,
      seenRounds: 0,
      revokedAt: null,
      rounds: [],
    }),
    /**
     * Replace or append one annotation, returning a new row.
     *
     * @param row - the current row.
     * @param annotation - the annotation to store, matched by id.
     * @returns a new validated row.
     */
    upsertAnnotation: (row, annotation) => {
      const annotations = row.annotations.filter((existing) => existing.id !== annotation.id)
      annotations.push(annotation)
      return validateRow({ ...row, annotations })
    },
    /**
     * Append one completed round to an annotation, returning a new row.
     *
     * @param row - the current row.
     * @param id - the annotation id.
     * @param round - the round payload; `seq` is assigned here.
     * @param options - `markSeen` records the reader as having seen the new round.
     * @returns a new validated row.
     */
    appendRound: (row, id, round, { markSeen = false } = {}) => {
      const annotations = row.annotations.map((annotation) => {
        if (annotation.id !== id) return annotation
        const rounds = [...annotation.rounds, { ...round, seq: annotation.rounds.length }]
        // Whoever just asked the question is looking at the answer, so the round
        // that was just committed is never the unread one.
        return { ...annotation, rounds, ...markSeen ? { seenRounds: rounds.length } : {} }
      })
      return validateRow({ ...row, annotations })
    },
    /**
     * Mark rounds seen, and revoke in one step when asked.
     *
     * @param row - the current row.
     * @param id - the annotation id.
     * @param options - `seenRounds` to record, `revokedAt` to set.
     * @returns a new validated row.
     */
    updateAnnotation: (row, id, { seenRounds, revokedAt } = {}) => {
      const annotations = row.annotations.map((annotation) => {
        if (annotation.id !== id) return annotation
        return {
          ...annotation,
          ...seenRounds === undefined ? {} : { seenRounds: Math.min(seenRounds, annotation.rounds.length) },
          ...revokedAt === undefined ? {} : { revokedAt },
        }
      })
      return validateRow({ ...row, annotations })
    },
  }
}
