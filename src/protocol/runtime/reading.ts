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

/** What a surface draws for the scope that it wants. `scope` names the wanted scope while that has no value, and whose
 *  value it is once there is one, so a renderer never has to be told the scope. `current` is false while another scope's
 *  value stands in: that value is safe to draw, never to act on. `idle` means that no scope is wanted. */
export type Held<Value> =
  | { readonly kind: "idle" }
  | (Unanswered & { readonly scope: string })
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
  if (previous.kind !== "ready" || (reading.kind === "failed" && previous.scope !== wanted)) return unread(previous, wanted, reading)
  return settled(previous, { ...previous, newer: reading, current: previous.scope === wanted })
}

function unread<Value>(previous: Held<Value>, scope: string, reading: Unanswered): Held<Value> {
  const same = previous.kind === reading.kind && previous.scope === scope
    && (reading.kind !== "failed" || (previous.kind === "failed" && previous.cause === reading.cause))
  return same ? previous : { ...reading, scope }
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

/** What the newest read of the wanted scope came to: the reread behind a value, else the first read. It is undefined once
 *  that read answered, and while nothing is chosen. */
export function newestAttempt(held: Held<unknown>): Unanswered | undefined {
  if (held.kind === "idle") return undefined
  return held.kind === "ready" ? held.newer : held
}

/** Whether a read of the wanted scope runs now. A second one would take its place, so a repeated key and a timer wait. */
export function isReading(held: Held<unknown>): boolean {
  return newestAttempt(held)?.kind === "reading"
}

/** Whether a surface offers to read `held` again: its first read failed, or the reread behind its value did. */
export function offersRetry(held: Held<unknown>): boolean {
  return newestAttempt(held)?.kind === "failed"
}

/** A value that a live view keeps up to date by itself, so it is here or still being read, and nothing has to be read
 *  again. Undefined means that it has not arrived. */
export function arriving<Value>(value: Value | undefined): Held<Value> {
  return hold<Value>(IDLE, "live", value === undefined ? READING : { kind: "ready", value })
}

/** What the wanted scope itself has answered, without the value that stands in for it. A reading that depends on
 *  `held` starts from this. */
export function readingOf<Value>(held: Held<Value>): Reading<Value> {
  if (held.kind === "idle") return READING
  return held.kind === "ready" && !held.current ? held.newer ?? READING : held
}

/** The web writes one character, and most of the terminal's words write three dots. */
export type Ellipsis = "…" | "..."

/** The words while nothing is there to show yet. `doing` names a read that the place of the words does not name. Every
 *  surface takes the words of a running read from here, so each says the same thing for the same state, and
 *  `bun run lint:client-readings` refuses any others. */
export const firstReadWords = (doing = "Reading", ellipsis: Ellipsis = "…"): string => `${doing}${ellipsis}`

/** The words beside content that a newer read is about to replace. A failure has words of its own. */
export function newerWords(newer: "reading", ellipsis?: Ellipsis): string
export function newerWords(newer: Unanswered["kind"] | undefined, ellipsis?: Ellipsis): string | undefined
export function newerWords(newer: Unanswered["kind"] | undefined, ellipsis: Ellipsis = "…"): string | undefined {
  return newer === "reading" ? `Updating${ellipsis}` : newer === "delayed" ? "Update delayed" : undefined
}

/** What a place outside a `ReadingView` says of `held` while it is read, or undefined once the newest read ended. */
export function readingWords(held: Held<unknown>, doing?: string, ellipsis?: Ellipsis): string | undefined {
  const newest = newestAttempt(held)?.kind
  if (newest === undefined || newest === "failed") return undefined
  return held.kind === "ready" ? newerWords(newest, ellipsis) : firstReadWords(doing, ellipsis)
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