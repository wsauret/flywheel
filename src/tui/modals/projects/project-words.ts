import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { holderName, projectRefusalText, projectStaysText, waitingChatsLabel, waitingChatsReason } from "../../../protocol/client/projects/project-data-copy.js"
import { FLYWHEEL_ON_ANOTHER_SYSTEM } from "../../../protocol/client/runtime/copy/runtime-fault-copy.js"
import type { AccountProjectRow } from "../../../protocol/rpc/account-projects.js"
import { formatStorageBytes } from "../../../protocol/store-reclaim.js"
import { displayWidth, graphemes, truncateToWidth } from "../../terminal/text.js"
import { formatCompactTimeAgo } from "../session-picker/picker-helpers.js"

type Tone = Extract<keyof TuiTheme, "text" | "textMuted" | "success" | "warning" | "error">

/** Words with the theme color that says what they mean. */
export interface ProjectWords {
  readonly text: string
  /** The path that the words introduce. */
  readonly path?: string
  readonly tone: Tone
}

/** What stands in place of a number whose turn to be read has not come, of one
 *  that could not be read, and of one that the project does not have. */
const NOT_READ = "·"
const UNREADABLE = "?"
const NONE = "-"

/** The numbers of a row, each in the words of its column. */
export function projectNumbers({ measured, lastUsedAt, accountHome }: AccountProjectRow, now: number) {
  const shown = (value: string | undefined) => measured === undefined ? NOT_READ : value ?? UNREADABLE
  return {
    chats: shown(measured?.chats?.toString()),
    // The data of the account home is among the account's own, which is no size of a project.
    size: accountHome ? NONE : shown(measured?.bytes === undefined ? undefined : formatStorageBytes(measured.bytes)),
    used: lastUsedAt === undefined ? NONE : formatCompactTimeAgo(now, lastUsedAt),
  }
}

/** The state of a project in a word or two, or nothing for one at rest. */
export function projectStateWord({ folderGone, state }: AccountProjectRow, deleting: boolean): ProjectWords | undefined {
  if (deleting) return { text: "deleting…", tone: "textMuted" }
  if (folderGone) return { text: "folder gone", tone: "warning" }
  if ("error" in state && state.error !== undefined) return { text: "open failed", tone: "error" }
  switch (state.kind) {
    case "asleep": return undefined
    case "held": return { text: "in use", tone: "warning" }
    default: return { text: state.kind, tone: "success" }
  }
}

/** A fact in one line of at most `width` columns. A path that does not fit
 *  loses its start, because its end names the folder. */
export function factToWidth({ text, path }: ProjectWords, width: number): string {
  if (path === undefined) return truncateToWidth(text, width, "…")
  if (displayWidth(text + path) <= width) return text + path
  const cut = `${text}…`
  let end = ""
  for (const { segment } of graphemes(path).toReversed()) {
    if (displayWidth(cut + segment + end) > width) break
    end = segment + end
  }
  return cut + end
}

/** The facts of one project, in groups. A pane that is too short cuts them
 *  from the end, and the footer still names what Enter does. */
export function projectFacts(row: AccountProjectRow, view: { readonly deleting: boolean; readonly now: number; readonly shownPath: (path: string) => string }): readonly (readonly ProjectWords[])[] {
  const { label, root, folderGone, state, data, accountHome, waiting, unlisted } = row
  const waits = waitingChatsLabel(row)
  const stays = accountHome ? projectRefusalText({ kind: "account-home" }, label) : data?.stays && projectStaysText(data.stays)
  return [
    [
      { text: [label, ...stateWords(row, view.deleting)].join(" · "), tone: "text" },
      { text: "Folder: ", path: view.shownPath(root), tone: folderGone ? "warning" : "textMuted" },
      data === undefined ? { text: "Flywheel cannot read this folder.", tone: "warning" } : { text: "Data: ", path: view.shownPath(data.directory), tone: "textMuted" },
    ],
    ..."error" in state && state.error !== undefined ? [[{ text: `Could not open: ${state.error}`, tone: "error" } as const]] : [],
    ...stays ? [[{ text: stays, tone: "text" } as const]] : [],
    ...waits && waiting ? [[{ text: `${waits}.`, tone: "text" }, { text: waitingChatsReason(waiting), tone: "textMuted" }] as const] : [],
    ...unlisted && !folderGone ? [[{ text: "It is not in the other lists. It comes back there when you open it.", tone: "textMuted" } as const]] : [],
    [{ text: numbersFact(row, view.now), tone: "text" }],
    ...data?.keepsFolder && !view.deleting ? [[{ text: projectRefusalText({ kind: "data-in-folder" }, label), tone: "textMuted" } as const]] : [],
    ...view.deleting ? [] : [[{ text: enterFact(row), tone: "textMuted" } as const]],
  ]
}

/** The state of a project where there is room to say who has it open. */
function stateWords(row: AccountProjectRow, deleting: boolean): readonly string[] {
  const { folderGone, state } = row
  if (deleting || state.kind !== "held") {
    const word = projectStateWord(row, deleting)
    return word === undefined ? [] : [word.text]
  }
  return [...folderGone ? ["folder gone"] : [], state.by === "another-system" ? "may be open on another system" : `open in ${holderName(state.by)}`]
}

function numbersFact(row: AccountProjectRow, now: number): string {
  const { measured, lastUsedAt, accountHome } = row
  const { chats, size, used } = projectNumbers(row, now)
  const numbers = measured === undefined ? [accountHome ? "Its sessions are not counted yet" : "Its sessions and its size are not read yet"] : [
    measured.chats === undefined ? "sessions cannot be counted" : `${chats} ${measured.chats === 1 ? "session" : "sessions"}`,
    ...accountHome ? [] : [measured.bytes === undefined ? "size cannot be read" : size],
  ]
  return [...numbers, ...(lastUsedAt === undefined ? [] : [`last used ${used} ago`])].join(" · ")
}

function enterFact({ label, folderGone, state }: AccountProjectRow): string {
  if (folderGone) return `Enter gives ${label} another folder.`
  if (state.kind !== "held") return `Enter starts a session in ${label}.`
  if (state.by === "another-system") return `${FLYWHEEL_ON_ANOTHER_SYSTEM}, may use it. Enter opens ${label}, where you can say that it has ended.`
  return `No session can start here until ${holderName(state.by)} closes ${label}.`
}