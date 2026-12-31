import { createSignal, untrack } from "solid-js"
import type { AccountTarget } from "../../../host.js"

/** One project open, from the tap until the page leaves or stays. */
interface Opening {
  readonly projectId: string
  readonly target: AccountTarget
  readonly withdrawn: AbortController
  /** Settles once the page no longer saves its input for this open. Present from the start of the save. */
  saving?: PromiseWithResolvers<void>
}

export interface ProjectChoice {
  /** Aborts when a newer choice of the person takes the place of this one. */
  readonly signal: AbortSignal
  /** Settles once a withdrawn open has let go of the page's input. Absent when none holds it. */
  readonly after: Promise<void> | undefined
  /** The project is open and the page saves its input now. */
  readonly saves: () => void
  readonly end: () => void
}

/** The one owner of a project open that waits. The newest choice of the person decides, so another project's session, a
 *  second session of the same project, and a place in this project each withdraw it. */
export function createProjectOpening() {
  const [current, setCurrent] = createSignal<Opening>()
  /** The last open that began to save, which can outlive its own withdrawal. */
  let saving: Opening | undefined
  const stay = () => {
    untrack(current)?.withdrawn.abort()
    setCurrent(undefined)
  }
  return {
    /** The project that opens. */
    opening: () => current()?.projectId,
    /** The session that opens there, when the choice named one. */
    openingSession: () => { const target = current()?.target; return target?.kind === "session" ? target.sessionId : undefined },
    /** Withdraws the open that waits: the person chose something in this project. */
    stay,
    /** Withdraws the open that waits only while it still goes to this place. */
    withdraw(projectId: string, target: AccountTarget) {
      const last = untrack(current)
      if (last?.projectId === projectId && samePlace(last.target, target)) stay()
    },
    /** Starts an open in place of the one that waits. `joined` means that the same place already opens. `leaving` means
     *  that the page already saves its input to leave, which no second departure may cut in on. */
    choose(projectId: string, target: AccountTarget): ProjectChoice | "joined" | "leaving" {
      const last = untrack(current)
      if (last?.projectId === projectId && samePlace(last.target, target)) return "joined"
      if (last?.saving) return "leaving"
      stay()
      const next: Opening = { projectId, target, withdrawn: new AbortController() }
      setCurrent(next)
      return {
        signal: next.withdrawn.signal,
        after: saving?.saving?.promise,
        saves() { next.saving = Promise.withResolvers(); saving = next },
        end() {
          next.saving?.resolve()
          if (saving === next) saving = undefined
          if (untrack(current) === next) setCurrent(undefined)
        },
      }
    },
  }
}

/** A tap on the row of a session that already opens adds nothing, also when a control of the row opened it. A live preview
 *  only visits the session, so a choice to open the session replaces it. */
function samePlace(last: AccountTarget, next: AccountTarget): boolean {
  if (last.kind === "session" && next.kind === "session") return last.sessionId === next.sessionId && (next.action === last.action || (next.action === undefined && last.action !== "preview"))
  return JSON.stringify(last) === JSON.stringify(next)
}
