import { SESSION_LIST_KEYS, type SessionListKey } from "./session-list-keys.js"

/** The keys of the Projects view. A row action beside Enter is a ctrl chord
 *  that the text field does not need, so it never competes with the search
 *  text. The view's footer and the /shortcuts reference both read them from
 *  here. */
export const PROJECTS_VIEW_KEYS = {
  newChat: { key: "enter", label: "start a session", shortLabel: "new session" },
  add: SESSION_LIST_KEYS.addProject,
  placeGone: { key: "enter", label: "give it another folder", shortLabel: "another folder" },
  place: { key: "ctrl+r", label: "give it another folder", shortLabel: "another folder" },
  delete: { key: "ctrl+d", label: "delete its data", shortLabel: "delete data" },
  close: { key: "esc", label: "close" },
} as const satisfies { readonly [name: string]: SessionListKey }
