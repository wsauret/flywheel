import { createSignal, onCleanup } from "solid-js"

import { lostWithLane } from "../../../protocol/client/runtime/connection-failures.js"
import type { AttachedRuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import type { FeedProjectChats } from "../../../protocol/client/session/account-feed-reader.js"
import type { SessionPreviewAppService } from "../../modals/session-picker/use-session-preview.js"
import type { ProjectLook, TerminalFeed } from "./terminal-chats.js"
import type { ProjectConnection, TerminalProjects } from "./terminal-projects.js"

/** A connection that the Sessions list made for itself. */
interface OwnConnection {
  readonly client: AttachedRuntimeClient
  /** Whether no window had the project open when the list connected. */
  readonly alone: boolean
  /** Ends the connection if the list is closed and no call waits for its answer. */
  readonly endIfDone: () => void
}

/** Reaches a project for the Sessions list: through the connection that the
 *  terminal holds, else through one of its own, which it makes on first use
 *  and ends after the list closed. It opens no tab and mounts no view. An
 *  action of the person uses the project, and the preview only looks at it. */
export function createListConnections(projects: Pick<TerminalProjects, "connect"> & {
  /** Looks at a project that is open. Absent for a terminal on another machine. */
  readonly look: TerminalFeed["look"] | undefined
  readonly find: (project: string) => Pick<ProjectConnection, "appService"> | undefined
  /** Whether some window has the project open now. A connection of the list counts as one. */
  readonly attended: (project: string) => boolean
}) {
  const [own, setOwn] = createSignal<ReadonlyMap<string, OwnConnection>>(new Map())
  /** Each look, by the state that the feed gave its project then. A look ends
   *  with its project, so one that opened again since, in a new state, gets a new look. */
  const looks = new Map<FeedProjectChats["state"], ProjectLook>()
  /** The state of each project that a look could not reach, such as one that closed meanwhile. */
  const [unseen, setUnseen] = createSignal<ReadonlySet<FeedProjectChats["state"]>>(new Set())
  let listOpen = false

  function open(project: string): OwnConnection {
    if (projects.connect === undefined) throw new Error("A terminal on another machine shows one project.")
    // Read before the connection makes the answer true.
    const alone = !projects.attended(project)
    const connection = projects.connect(project)
    const made: OwnConnection = {
      alone,
      ...countedConnection(connection, () => listOpen, () => {
        setOwn((held) => new Map([...held].filter(([, candidate]) => candidate !== made)))
      }),
    }
    setOwn((held) => new Map(held).set(project, made))
    return made
  }

  /** Reads through a look, which has no lane: the preview reads once for each chat. */
  function lookAt(project: Pick<FeedProjectChats, "id" | "root" | "state">, openLook: TerminalFeed["look"]): SessionPreviewAppService {
    const { state } = project
    const look = looks.get(state) ?? openLook(project)
    looks.set(state, look)
    return {
      onLane: (listener) => { listener(1); return () => {} },
      async query(request) {
        try { return await look.query(request) } catch (error) {
          // An error that the project answered is the fault of that chat alone.
          if (lostWithLane(error) && looks.get(state) === look) {
            looks.delete(state)
            void look.release()
            setUnseen((held) => new Set(held).add(state))
          }
          throw error
        }
      },
    }
  }

  function release(): void {
    listOpen = false
    for (const connection of own().values()) connection.endIfDone()
    for (const look of looks.values()) void look.release()
    looks.clear()
    setUnseen(new Set<FeedProjectChats["state"]>())
  }
  onCleanup(release)

  return {
    /** Keeps the connections that the list makes until `release`. */
    keep(): void { listOpen = true },
    client(project: string): AttachedRuntimeClient {
      return projects.find(project)?.appService ?? (own().get(project) ?? open(project)).client
    },
    /** How the preview reads a project, or nothing when only the feed knows its chats now. */
    look(project: Pick<FeedProjectChats, "id" | "root" | "state">): (() => SessionPreviewAppService) | undefined {
      // A connection to a project that another Flywheel has waits for as long as that one keeps it.
      if (project.state.kind === "held") return undefined
      const initialClient = projects.find(project.id)?.appService ?? own().get(project.id)?.client
      if (initialClient !== undefined) return () => initialClient
      const { look } = projects
      return look === undefined || project.state.kind !== "open" || unseen().has(project.state) ? undefined : () => lookAt(project, look)
    },
    /** Whether the list holds a connection of its own to a project that no
     *  window had open when it connected. */
    holdsAlone: (project: string): boolean => own().get(project)?.alone ?? false,
    release,
  }
}

export type ListConnections = ReturnType<typeof createListConnections>

/** The end of a connection fails the calls that still wait for its first
 *  lane, as while a project starts, so the end waits for every answer. */
function countedConnection(connection: ProjectConnection, wanted: () => boolean, ended: () => void): Omit<OwnConnection, "alone"> {
  const { appService } = connection
  let waiting = 0
  let over = false
  // A connection opens its lane, and opens it again after a break, only while someone listens.
  const stopListening = appService.subscribe(() => {})
  function endIfDone(): void {
    if (over || wanted() || waiting > 0) return
    over = true
    stopListening()
    ended()
    void connection.release()
  }
  function counted<T>(answer: Promise<T>): Promise<T> {
    waiting += 1
    const settled = (): void => {
      waiting -= 1
      endIfDone()
    }
    answer.then(settled, settled)
    return answer
  }
  return {
    client: {
      ...appService,
      dispatch: (mutation) => counted(appService.dispatch(mutation)),
      query: (request, options) => counted(appService.query(request, options)),
    },
    endIfDone,
  }
}
