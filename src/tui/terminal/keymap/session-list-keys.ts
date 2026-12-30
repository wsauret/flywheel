/** A key of the Sessions list and the name of what it does. A narrow footer
 *  shows `shortLabel` when it has one (PI-INTERACTION-190). */
export interface SessionListKey {
  readonly key: string
  readonly label: string
  readonly shortLabel?: string
}

/** The row actions of the Sessions list. Each is a ctrl chord, so it never
 *  competes with the search text (PI-INTERACTION-180). The list footer and
 *  the /shortcuts reference both read them from here. */
export const SESSION_ROW_KEYS = {
  delete: { key: "ctrl+d", label: "delete" },
  rename: { key: "ctrl+e", label: "rename" },
  copyId: { key: "ctrl+y", label: "copy session ID", shortLabel: "copy ID" },
  pin: { key: "ctrl+p", label: "pin" },
  unpin: { key: "ctrl+p", label: "unpin" },
  resume: { key: "ctrl+r", label: "resume" },
  interrupt: { key: "ctrl+g", label: "interrupt" },
  markRead: { key: "ctrl+t", label: "mark read", shortLabel: "read" },
  markUnread: { key: "ctrl+t", label: "mark unread", shortLabel: "unread" },
  closeChat: { key: "ctrl+x", label: "close session" },
  projectColor: { key: "ctrl+k", label: "choose project color", shortLabel: "color" },
  removeProject: { key: "ctrl+d", label: "remove project from the list", shortLabel: "remove project" },
} as const satisfies { readonly [name: string]: SessionListKey }

/** The Enter hint of the selected action on the Add project page. */
export const ADD_PROJECT_KEYS = {
  chooseFolder: { key: "enter", label: "choose a folder" },
  add: { key: "enter", label: "add" },
  completePath: { key: "enter", label: "complete path" },
  checkPath: { key: "enter", label: "check folder" },
} as const satisfies { readonly [name: string]: SessionListKey }

/** The keys of the list itself, which every selectable row shares. */
export const SESSION_LIST_KEYS = {
  inbox: { key: "ctrl+q", label: "Needs you" },
  open: { key: "enter", label: "open" },
  newChat: { key: "enter", label: "start a session on a project heading", shortLabel: "start a session" },
  viewAll: { key: "enter", label: "view all" },
  searchMore: { key: "enter", label: "search more projects" },
  joinWaiting: { key: "enter", label: "join the waiting sessions", shortLabel: "join sessions" },
  addProject: { key: "ctrl+a", label: "add project" },
  retryPreview: { key: "ctrl+f", label: "read the preview again after a failure" },
  complete: { key: "tab", label: "complete a folder path", shortLabel: "complete folder" },
  close: { key: "esc", label: "close" },
  back: { key: "left arrow (right for a left drawer)", label: "back to projects or close the overview when search is empty" },
} as const satisfies { readonly [name: string]: SessionListKey }
