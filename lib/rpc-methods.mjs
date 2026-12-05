// The wire contract between the two halves.
//
// This replaced a Typert Remote contract, which could not reach a browser from an
// out-of-tree plugin (`dsh-api-gateway` mounts only strict *generated* client
// contributions, and those are produced inside the harness repository). The
// endpoint names and their request validators are transport-independent and
// survived the change unchanged; only the carrier did.
//
// A dispatch table keyed by caller-supplied names is an escape surface, so the
// allowlist here is the only way a method is reached — see `isDispatchableMethod`.

/** Every endpoint this surface accepts, in contract order. */
export const RPC_METHODS = Object.freeze([
  'ping', 'list', 'resolve', 'create', 'revoke', 'markSeen',
  // Batch 2: the popup's own conversation.
  'ask', 'poll', 'abort',
])

/**
 * Build the request validators for every endpoint.
 *
 * @param deps - `{ z }`, the resolved zod namespace.
 * @returns `{ requests }`, a validator per method name.
 */
export function createRpcMethods({ z }) {
  const sessionId = z.string().min(1)
  const int = z.number().int().min(0)

  /**
   * A selection fingerprint captured in the browser. `quote` is the visible text
   * the reader selected; prefix/suffix are the context around it; `blockHash` is
   * a hash of the containing block's visible text, used only to break ties.
   */
  const fingerprint = z.object({
    quote: z.string().min(1),
    prefix: z.string(),
    suffix: z.string(),
    blockHash: z.string(),
    occurrenceFromEnd: int.nullable(),
  })

  const anchorRef = z.object({
    quote: z.string().min(1),
    prefix: z.string(),
    suffix: z.string(),
    blockHash: z.string(),
    msgId: z.string().nullable(),
    start: int.nullable(),
    end: int.nullable(),
    occurrenceFromEnd: int.nullable(),
    resolution: z.enum(['resolved', 'degraded', 'ambiguous', 'notfound']),
  })

  /**
   * One question about one anchored span.
   *
   * `id` and `anchor` both answer the same question from two sides, and the host
   * accepts either: a popup that already has a stored annotation sends its id,
   * and a fresh popup sends the span it resolved. Sending the ANCHOR is always
   * sufficient — the host looks the span up itself — which is what makes a
   * reloaded popup work even if it never learned its id. Supplying neither is
   * refused by the handler, not here, so the reason can name both ways to fix it.
   *
   * All three are optional rather than required-nullable: a required `null` would
   * be a field a caller must remember to send to say nothing, which is a coupling
   * with no benefit.
   */
  const askTarget = {
    id: z.string().min(1).nullable().optional(),
    anchor: anchorRef.nullable().optional(),
    /** The enclosing paragraph, attached once at creation and never resent. */
    context: z.string().nullable().optional(),
    /**
     * Whether `context` is text the reader wrote or pasted, rather than the paragraph the
     * anchor sits in. Custom material is passed to the model untruncated: the reader chose it,
     * the composer showed them the size, and clipping their own document without telling them
     * would be the worse failure.
     */
    contextIsCustom: z.boolean().optional(),
  }

  return {
    requests: {
      ping: z.object({ sessionId: z.string().nullable(), at: int }),
      list: z.object({ sessionId }),
      resolve: z.object({ sessionId, fingerprint }),
      create: z.object({
        sessionId,
        anchor: anchorRef,
        context: z.string().nullable().optional(),
        /** Set when the reader supplied the context themselves; stored so later rounds agree. */
        contextCustom: z.boolean().optional(),
        provider: z.string().nullable(),
        model: z.string().nullable(),
        createdAt: int,
      }),
      revoke: z.object({ sessionId, id: z.string().min(1), revokedAt: int }),
      markSeen: z.object({ sessionId, id: z.string().min(1), seenRounds: int }),
      // A question is free text, but not empty: an all-whitespace prompt asks
      // nothing, and paying for a provider call to answer it is a waste the
      // boundary can refuse for free.
      ask: z.object({
        sessionId,
        ...askTarget,
        question: z.string().refine((value) => value.trim().length > 0, { message: 'question is empty' }),
        at: int,
      }),
      poll: z.object({ sessionId, jobId: z.string().min(1) }),
      abort: z.object({ sessionId, jobId: z.string().min(1) }),
    },
  }
}

/**
 * Whether a caller-supplied name may reach a handler.
 *
 * The name arrives from the network, so it is checked against the contract
 * allowlist AND against the handler table's own properties. Both matter: the
 * allowlist keeps `__proto__`, `constructor` and `hasOwnProperty` out, and
 * `Object.hasOwn` keeps a lookup from walking the prototype chain even if the
 * allowlist were ever loosened.
 *
 * @param handlers - the handler table.
 * @param name - the requested method name.
 * @returns true when the name is dispatchable.
 */
export function isDispatchableMethod(handlers, name) {
  if (typeof name !== 'string') return false
  if (!RPC_METHODS.includes(name)) return false
  // A missing table must read as "not dispatchable", not throw: a throw here
  // would surface inside the request path and turn a clean refusal into an
  // unhandled error.
  if (handlers === null || typeof handlers !== 'object') return false
  if (!Object.hasOwn(handlers, name)) return false
  return typeof handlers[name] === 'function'
}
