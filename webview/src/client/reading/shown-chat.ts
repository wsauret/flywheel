/** The chat on screen in each project, for the phone app that a relaunch
 *  starts at its start URL with no history (PI-REMOTE-008). A project whose
 *  list is on screen has none. The screen stack reports each change, and the
 *  change is stored at once, because iOS ends the app with no further event. */

const keyOf = (scope: string): string => `flywheel.client.shown-chat:${scope}`

export function readShownChat(scope: string): string | undefined {
  try {
    return localStorage.getItem(keyOf(scope)) ?? undefined
  } catch {
    // A browser that refuses storage relaunches on the list.
    return undefined
  }
}

export function writeShownChat(scope: string, sessionId: string | undefined): void {
  try {
    if (sessionId === undefined) localStorage.removeItem(keyOf(scope))
    else localStorage.setItem(keyOf(scope), sessionId)
  } catch {
    // A browser that refuses storage relaunches on the list.
  }
}
