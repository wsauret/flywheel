import { createMemo } from "solid-js"

import { needingPlace, nextNeedingChat, type NeedingPlace } from "../../../protocol/client/session/needing-chats.js"
import { effectiveSessionShortTitle } from "../../../protocol/runtime/app-service-types.js"
import type { ShellServices } from "../../hooks/state/shell-state.js"
import { createChatVisits } from "./chat-visits.js"
import { tabKey, targetId, type PlacedTarget, type TerminalPlaces } from "../../terminal/terminal-places.js"
import type { TerminalChats } from "./terminal-chats.js"

/** The two keys that go to a chat without the list (PI-INTERACTION-283):
 *  back to the last one, and on to the next one that needs the person. */
export function createChatHops(deps: {
  readonly places: Pick<TerminalPlaces, "front" | "tabs">
  readonly chats: Pick<TerminalChats, "projects" | "needing">
  readonly open: (project: string, sessionId: string, title: string | undefined, questionAt?: number) => void
  readonly showToast: ShellServices["showToast"]
  readonly passing?: () => boolean
  readonly now?: () => number
}) {
  const { places, chats } = deps
  const front = createMemo(() => places.front())

  /** A chat that no tab holds and that its project does not list was deleted,
   *  or was an empty New Chat. A project that still reads its list misses none. */
  function existing(): (chat: PlacedTarget) => boolean {
    const tabs = new Set(places.tabs().map(tabKey))
    const projects = new Map(chats.projects().map((project) => [project.id, project]))
    return (chat) => {
      if (tabs.has(tabKey(chat))) return true
      const project = projects.get(chat.project)
      return project !== undefined && (project.chats.kind !== "listed" || project.listed.some(({ id }) => id === targetId(chat.target)))
    }
  }
  const visits = createChatVisits(front, { existing, ...(deps.passing === undefined ? {} : { passing: deps.passing }), ...(deps.now === undefined ? {} : { now: deps.now }) })

  function lastChat(): void {
    const chat = visits.back()
    if (chat === undefined) { deps.showToast({ message: "No earlier session to go back to", variant: "info" }); return }
    const id = targetId(chat.target)
    const listed = chats.projects().find((project) => project.id === chat.project)?.listed.find((row) => row.id === id)
    deps.open(chat.project, id, listed && effectiveSessionShortTitle(listed.title, listed.shortTitle))
  }

  /** The chat that the last press went to, and its place in the group. Reading
   *  a stopped chat takes it out, and its place still says which one is next. */
  let reached: { readonly project: string; readonly id: string; readonly place: NeedingPlace } | undefined

  function nextNeedsYou(): void {
    const projects = chats.needing()
    const { project: at, target } = front()
    const id = target && targetId(target)
    const own = projects.find((project) => project.id === at)
    const here = id === undefined ? undefined : own?.needing.get(id)
    const left = reached?.project === at && reached.id === id ? reached.place : undefined
    const next = nextNeedingChat(projects, own && here ? needingPlace(own.id, here) : left)
    if (next === undefined || (next.project === own && next.chat.id === id)) { deps.showToast({ message: "No other session needs you", variant: "info" }); return }
    const { project, chat, place } = next
    reached = { project: project.id, id: chat.id, place }
    deps.open(project.id, chat.id, effectiveSessionShortTitle(chat.title, chat.shortTitle), chat.question?.openedAt)
  }

  return { lastChat, nextNeedsYou, continueAs: visits.continueAs }
}
