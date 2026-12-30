import type { AccountFeedProject } from "../../rpc/account-feed.js"
import type { ProjectHolder } from "../../runtime/project-holder.js"
import type { AccountProjectRow, ProjectDataStays } from "../../rpc/account-projects.js"
import type { EarlierProject, ProjectRefusal } from "../../runtime/project-acts.js"
import { formatStorageBytes } from "../../store-reclaim.js"
import { BOTH_OPEN_RISK, FLYWHEEL_ON_ANOTHER_SYSTEM, openedElsewhereAt } from "../runtime/copy/runtime-fault-copy.js"
import { firstReadWords } from "../../runtime/reading.js"

const countNoun = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`

/** The words of the setting "Project data" (PI-INTERACTION-260). Only the
 *  Flywheel folder asks first, because a project that moved cannot move back. */
export const PROJECT_DATA_COPY = {
  places: { "project-folder": "In each project folder", "flywheel-folder": "In the Flywheel folder" },
  confirmation: {
    title: "Move project data to the Flywheel folder?",
    detail: "Each project moves when Flywheel next opens it. An earlier release of Flywheel can then no longer open that project. A project that moved cannot move back.",
    action: "Move project data",
  },
  chosen: {
    "flywheel-folder": "Each project moves when it next opens. Use /restart to move the projects that are open now.",
    "project-folder": "No more projects move. A project that moved stays in the Flywheel folder.",
  },
} as const

/** The answer of a terminal on another machine to the Projects command and its Settings row. */
export const PROJECTS_ELSEWHERE = "This project is on another machine. Open Projects in a terminal there."

/** The other Flywheel process that is known to have a project open, as a person knows it. */
export function holderName(by: Exclude<ProjectHolder, "another-system">): string {
  switch (by) {
    case "headless": return "a headless run"
    case "running-on-another-system": return "a Flywheel on another system"
    default: return `the ${by} Flywheel`
  }
}

/** Why data of a project is not in the Flywheel folder. */
export function projectStaysText({ reason, file, settingsMoved }: ProjectDataStays): string {
  switch (reason) {
    case "another-disk": return `The data stays in the project folder, because that folder is on another disk.${settingsMoved ? " Its settings and prompt history are in the Flywheel folder." : ""}`
    case "tracked-store": return "The repository tracks the sessions file in the project folder. Flywheel does not read or change that file."
    case "account-home": return "The data stays here, because this is your home folder."
    case "next-open": return "The data moves to the Flywheel folder when the project next opens."
    case "unproven-build": return "The data moves to the Flywheel folder when the project opens again. This version of Flywheel had to open one project first."
    case "git-silent": return "The data stays in the project folder, because Git could not say which files there it tracks. The next open tries again."
    case "open-elsewhere": return "The data stays in the project folder, because another Flywheel had it open. The next open tries again."
    case "another-system": return `The data stays in the project folder, because ${FLYWHEEL_ON_ANOTHER_SYSTEM}, may have it open. The next open tries again.`
    case "file-held": return `The data stays in the project folder, because a program holds ${file ?? "a file there"}. Close that program. The next open tries again.`
    case "no-links": return "The data stays in the project folder, because its file system does not allow the move."
    case "settings-unreadable": return "The data stays in the project folder, because flywheel.toml cannot be read. Repair that file. The next open tries again."
    case "command-runs": return "The data stays in the project folder, because a command that Flywheel started before an update still runs. The next open tries again."
    case "earlier-chats-elsewhere": return "The data stays in the project folder, because the earlier sessions of the project are in another Flywheel folder."
    case "store-unreadable": return "The data stays in the project folder, because this version of Flywheel cannot read it."
  }
}

/** Why an act on `label` was refused. */
export function projectRefusalText(refusal: ProjectRefusal, label: string): string {
  if (refusal.kind === "failed") return refusal.message
  const named = refusal.label ?? label
  switch (refusal.kind) {
    case "held": return refusal.by === "another-system"
      ? `${FLYWHEEL_ON_ANOTHER_SYSTEM}, may have ${named} open. Close it there first.`
      : `${named} is open in ${holderName(refusal.by)}. Close it there first.`
    case "unknown": return `${named} is no longer in the list.`
    case "open-here": return `${named} is open in a window. Close its tabs first.`
    case "working": return `An agent or a command works in ${named}. Wait until it ends, or stop it first.`
    case "account-home": return `${named} is your home folder. Its data is part of your Flywheel folder, so it stays.`
    case "no-directory": return "That is not an existing folder. Type the path of a folder on this computer."
    case "folder-is-home": return "That is your home folder. Choose the folder of the project."
    case "folder-is-flywheel": return "That folder belongs to Flywheel. Choose the folder of the project."
    case "data-in-folder": return `The data of ${named} is in its folder, so it cannot get another one. Move or rename the folder itself. Flywheel finds it there.`
  }
}

/** A question before an act that cannot be undone, and the words of its yes. */
interface ProjectQuestion {
  readonly title: string
  readonly detail: string
  readonly action: string
  /** What the question has to name is still being read, so it takes no yes yet. */
  readonly waits?: true
}

/** What a deletion takes and what it leaves, for the question before it. It
 *  names the number of chats and the size, or that one cannot be read, and
 *  waits until it knows. */
export function deleteProjectQuestion({ label, measured }: Pick<AccountProjectRow, "label" | "measured">): ProjectQuestion {
  const title = `Delete all Flywheel data of ${label}?`
  const rest = "The files of the project stay. This cannot be undone."
  const action = "Delete data"
  if (measured === undefined) return { title, detail: `${firstReadWords("Reading how many sessions it has and how large it is")} ${rest}`, action, waits: true }
  const { chats, bytes } = measured
  const taken = [chats === undefined ? "Its sessions" : countNoun(chats, "session"), ...(bytes === undefined ? [] : [formatStorageBytes(bytes)]), "its memory", "and its settings"].join(", ")
  const unread = [...(chats === undefined ? ["number of sessions"] : []), ...(bytes === undefined ? ["size"] : [])].join(" and the ")
  return { title, detail: `${taken}. ${unread === "" ? "" : `The ${unread} cannot be read. `}${rest}`, action }
}

/** A question with two answers, the one that is chosen `first`, what stands
 *  there while the yes is done, and what Escape does. */
export interface ProjectAnswers {
  readonly title: string
  readonly detail: string
  readonly yes: string
  readonly no: string
  readonly first: "yes" | "no"
  readonly sending: string
  readonly escape: string
}

/** The question whether the new folder `here` is that of an earlier project
 *  (PI-INTERACTION-256). `here` can be the path that the earlier project had,
 *  when another folder took its place. */
export function sameFolderQuestion({ label, root, chats }: EarlierProject, here: string): ProjectAnswers {
  return {
    title: `Is this the folder of ${label}?`,
    detail: root === here
      ? `This folder replaced that project's folder at ${root}. The project has ${countNoun(chats, "session")}.`
      : `Its ${countNoun(chats, "session")} ${chats === 1 ? "was" : "were"} in ${root}, which is gone.`,
    yes: "Yes, use its sessions", no: "No, this is another project", first: "yes", sending: "Bringing the sessions here…", escape: "ask later",
  }
}

/** The question whether the Flywheel on another system ended, whose chats wait
 *  to join `label` (PI-INTERACTION-259). Its yes is a risk, so it is not chosen first. */
export function otherFlywheelEndedQuestion(label: string, since: number): ProjectAnswers {
  return {
    title: "Has the other Flywheel ended?", detail: `${FLYWHEEL_ON_ANOTHER_SYSTEM}, may have the folder of ${label} open. ${openedElsewhereAt(since)} ${BOTH_OPEN_RISK}`,
    yes: "It has ended. Join its sessions", no: "Cancel", first: "no", sending: "Joining the sessions…", escape: "close",
  }
}

/** The question before `label` gets a folder whose chats belong to `other`. */
export function joinProjectsQuestion(label: string, other: string, chats: number): ProjectQuestion {
  return { title: `Make ${label} and ${other} one project?`, detail: `That folder already has ${countNoun(chats, "session")}. They join the sessions of ${label}, which keeps its own memory and settings. This cannot be undone.`, action: "Make one project" }
}

/** The row for the chats of a second store that wait to join, or undefined for a project without any. */
export function waitingChatsLabel({ waiting }: Pick<AccountFeedProject, "waiting">): string | undefined {
  if (waiting === undefined || waiting.count === 0) return undefined
  if (waiting.ended) return `${waiting.count === undefined ? "The waiting sessions" : countNoun(waiting.count, "session")} join${waiting.count === 1 ? "s" : ""} when the agents here end`
  if (waiting.count === undefined) return "Some sessions may wait in the project folder"
  return `${countNoun(waiting.count, "session")} ${waiting.count === 1 ? "waits" : "wait"} in the project folder`
}

/** Why those chats wait. */
export function waitingChatsReason({ running, ended }: NonNullable<AccountFeedProject["waiting"]>): string {
  if (ended) return "They were made by a Flywheel on another system that ended. An agent works in this project now, and they join it after that."
  return running
    ? "A Flywheel on another system, such as a container, uses them now. They join this project when it has ended and the project opens again."
    : `${FLYWHEEL_ON_ANOTHER_SYSTEM}, may still use them. They join this project once it has ended.`
}

/** Where the earlier chats are that this Flywheel cannot reach (PI-INTERACTION-258), for the top of a new chat and for a headless run. */
export function earlierChatsText({ entry, computer }: { readonly entry: string; readonly computer: string }): string {
  return `The earlier sessions of this project are in ${entry} on ${computer}. Sessions that you start here stay in the project folder and join them later.`
}
