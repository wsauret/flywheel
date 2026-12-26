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
  resume: { key: "ctrl+r", label: "resume" },
  interrupt: { key: "ctrl+g", label: "interrupt" },
  markRead: { key: "ctrl+t", label: "mark read", shortLabel: "read" },
  markUnread: { key: "ctrl+t", label: "mark unread", shortLabel: "unread" },
  closeChat: { key: "ctrl+x", label: "close session" },
} as const satisfies { readonly [name: string]: SessionListKey }

/** The keys of the list itself, which every selectable row shares. */
export const SESSION_LIST_KEYS = {
  open: { key: "enter", label: "open" },
  close: { key: "esc", label: "close" },
} as const satisfies { readonly [name: string]: SessionListKey }
