/** The requests of this computer to a cloud machine. Each one has one identity and one answer (ARCH-TOOLS-094). */

import { uniqueId } from "../../../../infra/substrate/facts/unique-id.js"
import { MalformedMessage, type Json } from "../messages/envelope.js"
import { decodeAnswer, type Answer, type HostMessage, type Request, type RequestKind } from "../messages/messages.js"
import type { WireResult } from "../messages/values.js"
import type { MachineConnection } from "./machine-connection.js"

/** How long an aborted request waits for its answer while no socket is open. The abort itself still arrives there. */
const OFFLINE_ABORT_MS = 5_000

/** What an answer gives beside its value. */
export interface Answered<Value> {
  readonly value: Value
  readonly bytes: Uint8Array<ArrayBuffer>
}

interface RequestOptions {
  /** The identity of the request, for a caller that speaks of it while it runs. */
  readonly id?: string
  /** Aborts the work on the machine. The answer then says what became of it, unless the machine cannot be reached. */
  readonly signal?: AbortSignal | undefined
  readonly onOutput?: (text: string) => void
  /** Takes the start of a reply that the call goes on reading. */
  readonly onHead?: (head: Answered<WireResult>) => void
}

/** The request was aborted while the machine could not be reached, so nobody here knows what became of it. */
export class AbortedOffline extends Error {
  constructor() { super("The call was aborted while the cloud machine could not be reached. The machine gets the abort when the connection is back.") }
}

export interface MachineCalls {
  ask<Kind extends RequestKind>(request: Extract<Request, { kind: Kind }>, bytes?: Uint8Array, options?: RequestOptions): Promise<Answered<Answer<Kind>>>
  /** Takes a message that belongs to a request. False for any other message.
   *  @throws {MalformedMessage} When it answers what nobody asked. */
  receive(message: HostMessage, bytes: Uint8Array<ArrayBuffer>): boolean
  fail(error: Error): void
}

interface Pending {
  readonly answer: (value: Json, bytes: Uint8Array<ArrayBuffer>) => void
  readonly reject: (error: Error) => void
  readonly options: RequestOptions
}

export function createMachineCalls({ send, connected }: Pick<MachineConnection, "send" | "connected">): MachineCalls {
  /** A request stays here until its answer arrives, also when nobody waits for it any more. */
  const pending = new Map<string, Pending>()
  let failed: Error | undefined

  const requestOf = (id: string): Pending => {
    const request = pending.get(id)
    if (!request) throw new MalformedMessage("The tool host speaks of a request that is not open")
    return request
  }

  return {
    async ask(request, bytes, options = {}) {
      const { signal, id = uniqueId() } = options
      if (failed) throw failed
      signal?.throwIfAborted()
      const { promise, resolve, reject } = Promise.withResolvers<Answered<Answer<typeof request.kind>>>()
      let patience: ReturnType<typeof setTimeout> | undefined
      const giveUpOffline = (): void => { patience = setTimeout(() => { if (connected()) giveUpOffline(); else reject(new AbortedOffline()) }, OFFLINE_ABORT_MS) }
      const onAbort = (): void => {
        send({ kind: "abort", of: id })
        giveUpOffline()
      }
      pending.set(id, { answer: (value, data) => { resolve({ value: decodeAnswer(request.kind, value), bytes: data }) }, reject, options })
      send({ kind: "request", id, request }, bytes)
      signal?.addEventListener("abort", onAbort, { once: true })
      try { return await promise } finally {
        clearTimeout(patience)
        signal?.removeEventListener("abort", onAbort)
      }
    },
    receive(message, bytes) {
      switch (message.kind) {
        case "answer": requestOf(message.id).answer(message.value, bytes); pending.delete(message.id); return true
        case "failure": requestOf(message.id).reject(new Error(message.error)); pending.delete(message.id); return true
        case "output": requestOf(message.id).options.onOutput?.(message.text); return true
        case "head": requestOf(message.id).options.onHead?.({ value: message.value, bytes }); return true
        default: return false
      }
    },
    fail(error) {
      failed = error
      for (const { reject } of pending.values()) reject(error)
      pending.clear()
    },
  }
}
