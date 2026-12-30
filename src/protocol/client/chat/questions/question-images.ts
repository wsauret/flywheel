/**
 * How a client reads the bytes of the images that an agent showed with a
 * question or one of its choices (PI-INTERACTION-195). A question row states
 * only an image's media type and size (ARCH-PROTOCOL-059); every preview, in
 * the pending question and in answered history, reads the bytes here, so the
 * terminal and the web client keep the same retry and the same few images.
 */

import type { AttachedRuntimeClient } from "../../../runtime/app-service-types.js"
import type { QuestionImageQuery, QuestionImageResult } from "../../../session/question-protocol-types.js"
import { createReadRetry, type ReadTimers } from "../../runtime/background-reads.js"
import { lostWithLane } from "../../runtime/connection-failures.js"

/** One image that an agent showed with a question or one of its choices. */
export type QuestionImageAddress = Omit<QuestionImageQuery, "type">

export interface QuestionImageReads {
  /** A result read before and still kept, so a preview that mounts again,
   *  such as an answered question that becomes a history row, draws at once. */
  held(address: QuestionImageAddress): QuestionImageResult | undefined
  /** Reads one image. It settles only with the image or `missing`: a read
   *  that fails reads again with the shared background-read backoff, and a
   *  read lost with its lane reads again on the next lane (PI-INTERACTION-063).
   *  Reads of one address share one query. */
  read(address: QuestionImageAddress): Promise<QuestionImageResult>
}

// The pending question and its history rows read the same few images, and a
// scrolled transcript mounts a history row again. A small bound keeps a long
// session from holding every image it ever showed.
const RETAINED_IMAGES = 32

/** The two members of a runtime client that the reads use. */
interface QuestionImageClient {
  query(query: QuestionImageQuery, options?: { signal: AbortSignal }): Promise<QuestionImageResult>
  readonly onLane: AttachedRuntimeClient["onLane"]
}

const shared = new WeakMap<object, QuestionImageReads>()

/** The question image reads of one connection. Every surface that reads
 *  through the same connection shares one set of kept images. */
export function questionImageReads(client: QuestionImageClient, timers?: ReadTimers): QuestionImageReads {
  let reads = shared.get(client.query)
  if (reads === undefined) {
    reads = createQuestionImageReads(client, timers)
    shared.set(client.query, reads)
  }
  return reads
}

/** Keep the previews and retries of a temporary question form separate from
 *  the foreground connection. Aborting the form ends outstanding reads. */
export function scopedQuestionImageReads(client: QuestionImageClient, signal: AbortSignal, timers?: ReadTimers): QuestionImageReads {
  return createQuestionImageReads(client, timers, signal)
}

function createQuestionImageReads(client: QuestionImageClient, timers?: ReadTimers, signal?: AbortSignal): QuestionImageReads {
  const kept = new Map<string, QuestionImageResult>()
  const reading = new Map<string, Promise<QuestionImageResult>>()
  let lane = 0
  let opened = Promise.withResolvers<void>()
  const detach = client.onLane((id) => {
    lane = id
    opened.resolve()
    opened = Promise.withResolvers()
  })
  const close = () => { detach(); opened.resolve() }
  if (signal?.aborted) close()
  else signal?.addEventListener("abort", close, { once: true })
  const laneAfter = (seen: number): Promise<void> => lane > seen || signal?.aborted ? Promise.resolve() : opened.promise.then(() => laneAfter(seen))
  const keyOf = (address: QuestionImageAddress) => JSON.stringify([address.sessionId, address.toolUseId, address.question, address.choiceId ?? null])
  const keep = (key: string, result: QuestionImageResult) => {
    kept.delete(key)
    kept.set(key, result)
    const oldest = kept.keys().next().value
    if (kept.size > RETAINED_IMAGES && oldest !== undefined) kept.delete(oldest)
  }

  async function load(address: QuestionImageAddress): Promise<QuestionImageResult> {
    // The loop below reads again itself, so the retry's own callback has nothing to start.
    const retry = createReadRetry(client, "question image", () => {}, undefined, timers)
    signal?.addEventListener("abort", retry.dispose, { once: true })
    try {
      for (;;) {
        if (signal?.aborted) return { kind: "missing" }
        const seen = lane
        try {
          const result = await retry.read(() => {
            signal?.throwIfAborted()
            return client.query({ type: "questionImage", ...address }, signal && { signal })
          })
          retry.succeeded()
          return result
        } catch (cause) {
          retry.failed(cause)
          if (lostWithLane(cause)) await laneAfter(seen)
        }
      }
    } finally {
      signal?.removeEventListener("abort", retry.dispose)
      retry.dispose()
    }
  }

  return {
    held(address) {
      const key = keyOf(address)
      const result = kept.get(key)
      if (result !== undefined) keep(key, result)
      return result
    },
    read(address) {
      const key = keyOf(address)
      const result = kept.get(key)
      if (result !== undefined) {
        keep(key, result)
        return Promise.resolve(result)
      }
      let pending = reading.get(key)
      if (pending === undefined) {
        pending = load(address).then((loaded) => {
          reading.delete(key)
          keep(key, loaded)
          return loaded
        })
        reading.set(key, pending)
      }
      return pending
    },
  }
}
