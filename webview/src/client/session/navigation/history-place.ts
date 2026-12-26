import type { SessionState } from "../session-state.js"

/** The session a history entry shows. Every writer of an entry states it,
 *  so a host that follows the selection with the page address can tell an
 *  entry the client wrote for the new selection from one it must push. */
export const SESSION_KEY = "flywheelSession"
/** The views that the session of a history entry was opened from, nearest
 *  first (`SessionDestination.openedFrom`), so a reload, Back, and Forward keep
 *  them. Absent when the page knows none. */
const OPENED_FROM_KEY = "flywheelOpenedFrom"

export function sessionOf(state: unknown): string | undefined {
  if (!(state instanceof Object) || !(SESSION_KEY in state)) return undefined
  return typeof state[SESSION_KEY] === "string" ? state[SESSION_KEY] : undefined
}

function openedFromOf(state: unknown): readonly string[] | undefined {
  if (!(state instanceof Object) || !(OPENED_FROM_KEY in state)) return undefined
  const value = state[OPENED_FROM_KEY]
  return Array.isArray(value) && value.every((id) => typeof id === "string") ? value : undefined
}

/** `state` as the entry that shows `sessionId`. A view on the recorded way
 *  back keeps the part of it that lies under that view, and any other session
 *  has none. */
export function entryShowing(state: unknown, sessionId: string | undefined) {
  const { [OPENED_FROM_KEY]: _recorded, ...rest }: { readonly [key: string]: unknown } = state instanceof Object ? { ...state } : {}
  const views = [sessionOf(state), ...openedFromOf(state) ?? []]
  const openedFrom = sessionId === undefined || !views.includes(sessionId) ? [] : views.slice(views.indexOf(sessionId) + 1)
  return { ...rest, ...(openedFrom.length === 0 ? {} : { [OPENED_FROM_KEY]: openedFrom }), [SESSION_KEY]: sessionId }
}

/** The way back that a page before this one handed over for one session. */
interface HandedPlace {
  readonly sessionId: string | undefined
  readonly openedFrom: readonly string[] | undefined
}

/** Keeps the shown session's way back in the history entry that shows it.
 *  `handed` serves the page's first move alone, for a page whose replacement
 *  starts with no history, as an editor's does. */
export function createHistoryPlaces(history: Pick<History, "state" | "replaceState">, handed: HandedPlace | undefined) {
  let first = handed
  return {
    /** The way back that the current entry records for `sessionId`. */
    recorded(sessionId: string): readonly string[] | undefined {
      const adopted = first
      first = undefined
      if (sessionOf(history.state) === sessionId) {
        const openedFrom = openedFromOf(history.state)
        if (openedFrom !== undefined) return openedFrom
      }
      return adopted?.sessionId === sessionId ? adopted.openedFrom : undefined
    },
    /** Makes the current entry the one of `shown` when it still names `gone`.
     *  A host that follows the selection with the page address then takes the
     *  address into this entry instead of pushing another over it. */
    reuse(gone: string, shown: string): void {
      if (sessionOf(history.state) === gone) history.replaceState(entryShowing(history.state, shown), "")
    },
    /** Writes the shown session's way back once the current entry shows it. */
    keep({ sessionId, destination: { openedFrom = [] } }: Pick<SessionState, "sessionId" | "destination">): void {
      const state: unknown = history.state
      if (sessionId === undefined || !(state instanceof Object) || sessionOf(state) !== sessionId) return
      const kept = openedFromOf(state) ?? []
      if (kept.length === openedFrom.length && kept.every((id, index) => id === openedFrom[index])) return
      const { [OPENED_FROM_KEY]: _replaced, ...rest }: { readonly [key: string]: unknown } = { ...state }
      history.replaceState(openedFrom.length === 0 ? rest : { ...rest, [OPENED_FROM_KEY]: openedFrom }, "")
    },
  }
}
