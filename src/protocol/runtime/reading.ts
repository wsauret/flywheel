import { errorMessage } from "../../infra/diagnostics/error-message.js"

/** The newest attempt runs, waits for the connection, whose next lane reads again, or failed on its own. */
export type Unanswered =
  | { readonly kind: "reading" }
  | { readonly kind: "delayed" }
  | { readonly kind: "failed"; readonly cause: unknown }

/** What one source has answered for one scope. A real "none" is a ready value, such as null or an empty list, so it
 *  never looks like a source that has not answered. `newer` is the reread that runs or failed behind a ready value. */
export type Reading<Value> =
  | Unanswered
  | { readonly kind: "ready"; readonly value: Value; readonly newer?: Unanswered | undefined }

/** What a surface draws for the scope that it wants. `scope` names whose value it is, and `current` is false while
 *  another scope's value stands in: that value is safe to draw, never to act on. `idle` means that no scope is wanted. */
export type Held<Value> =
  | { readonly kind: "idle" }
  | Unanswered
  | HeldValue<Value>

interface HeldValue<Value> {
  readonly kind: "ready"
  readonly value: Value
  readonly newer?: Unanswered | undefined
  readonly scope: string
  readonly current: boolean
}

declare const CURRENT: unique symbol

/** A value of the wanted scope. Only `currentOf` makes one, so a write that takes it refuses a held value when it
 *  compiles, and the write takes its target from the value. */
export interface Current<Value> extends HeldValue<Value> {
  readonly current: true
  readonly [CURRENT]: true
}

export const IDLE = { kind: "idle" } as const
export const READING = { kind: "reading" } as const
export const DELAYED = { kind: "delayed" } as const

/** The one rule for a value whose scope changes (ARCH-PROTOCOL-086). Give it what was drawn last, the scope that is
 *  wanted now, and what the source has answered for that scope.
 *
 *  A ready reading always shows. Until the wanted scope answers, the last value stays. A failure keeps only the wanted
 *  scope's own value, because nothing will replace another scope's. An undefined scope clears the value. An unchanged
 *  result keeps its reference, so a caller can apply the rule on every publication. */
export function hold<Value>(previous: Held<Value>, wanted: string | undefined, reading: Reading<Value>): Held<Value> {
  if (wanted === undefined) return IDLE
  if (reading.kind === "ready") return settled(previous, { ...reading, scope: wanted, current: true })
  if (previous.kind !== "ready" || (reading.kind === "failed" && previous.scope !== wanted)) return reading
  return settled(previous, { ...previous, newer: reading, current: previous.scope === wanted })
}

function settled<Value>(previous: Held<Value>, next: HeldValue<Value>): Held<Value> {
  return previous.kind === "ready" && previous.value === next.value && previous.scope === next.scope
    && previous.current === next.current && previous.newer === next.newer ? previous : next
}

/** What a surface draws, whichever scope it is of, or undefined before any value. Never the input of a write or of a
 *  read for another scope: `currentOf` gives that. */
export function shownOf<Value>(held: Held<Value>): Value | undefined {
  return held.kind === "ready" ? held.value : undefined
}

/** The value that an action, or a read that follows from this one, may use. It is undefined while another scope's value
 *  stands in. */
export function currentOf<Value>(held: Held<Value>): Current<Value> | undefined {
  return isCurrent(held) ? held : undefined
}

function isCurrent<Value>(held: Held<Value>): held is Current<Value> {
  return held.kind === "ready" && held.current
}

/** Whether another scope's value stands in, so an action on what is drawn has to wait. */
export function standsIn(held: Held<unknown>): boolean {
  return held.kind === "ready" && !held.current
}

/** What `held` says beside its content: a reread or a scope change that runs, waits, or failed. */
export function newerOf(held: Held<unknown>): Unanswered | undefined {
  return held.kind === "ready" ? held.newer : undefined
}

/** What the wanted scope itself has answered, without the value that stands in for it. A reading that depends on
 *  `held` starts from this. */
export function readingOf<Value>(held: Held<Value>): Reading<Value> {
  if (held.kind === "idle") return READING
  return held.kind === "ready" && !held.current ? held.newer ?? READING : held
}

/** The words for a first read that failed, whose content `what` names. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a rejection can carry any value.
export const firstReadFailure = (what: string, cause: unknown): string => `Could not read ${what}: ${errorMessage(cause)}`

/** `next`, or `previous` when both hold the same data, so an equal answer under a fresh identity rebuilds nothing. */
export function keepEqual<Value>(previous: Value | undefined, next: Value): Value {
  return previous !== undefined && sameData(previous, next) ? previous : next
}

/** Compares wire data: primitives, arrays and plain objects. Every other object is equal only to itself. */
function sameData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false
  const prototype: unknown = Object.getPrototypeOf(left)
  if (prototype !== Object.getPrototypeOf(right) || (prototype !== Object.prototype && prototype !== Array.prototype)) return false
  const [before, after] = [Object.entries(left), new Map(Object.entries(right))]
  return before.length === after.size && before.every(([key, value]) => after.has(key) && sameData(value, after.get(key)))
}