import { createEffect, createMemo, type Accessor } from "solid-js"

const KEY = "flywheel.client.shown-theme"

function readShownTheme(): string | undefined {
  try {
    return localStorage.getItem(KEY) ?? undefined
  } catch {
    // A browser that refuses storage starts in the host's colors.
    return undefined
  }
}

function writeShownTheme(theme: string | undefined): void {
  try {
    if (theme === undefined) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, theme)
  } catch {
    // A browser that refuses storage starts in the host's colors.
  }
}

/** The theme to draw. Until the settings are read it is the theme last on
 *  screen in this browser, so a client that opens another project or loads
 *  again never shows the host's own colors first (PI-REMOTE-042). Only the
 *  settings change or remove it. */
export function createShownTheme(settings: Accessor<{ readonly theme?: string } | undefined>): Accessor<string | undefined> {
  const last = readShownTheme()
  const theme = createMemo(() => {
    const read = settings()
    return read ? read.theme : last
  })
  createEffect(() => writeShownTheme(theme()))
  return theme
}
