import { projectHistoryKey } from "../src/app/composer/composer-history.js"
import type { InputReloadStorage } from "../src/client/input/input-reload-checkpoint.js"
import { browserInputReloadStorage, inputReloadScopes, moveBrowserInputReload } from "../src/client/input/input-reload-storage.js"

/** The start of a scope that named the project by its path. */
const PATH_SCOPE = "local:"

/** Moves what this browser saved for the project under its path, the prompt
 *  history and this tab's draft and queued messages, to the page's origin.
 *  The page carried the path in its markup, where every local request could
 *  read it. What the origin holds already stays.
 *  Compatibility: last written by v0.1.7. */
async function adoptPathScope(origin: string): Promise<void> {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? "")
    for (const key of keys.filter((candidate) => candidate.startsWith(projectHistoryKey(PATH_SCOPE)))) {
      const history = localStorage.getItem(key)
      if (history !== null && localStorage.getItem(projectHistoryKey(origin)) === null) localStorage.setItem(projectHistoryKey(origin), history)
      localStorage.removeItem(key)
    }
  } catch {
    // A browser that refuses storage keeps no history either way.
  }
  for (const scope of await inputReloadScopes(PATH_SCOPE)) await moveBrowserInputReload(scope, origin)
}

/** This tab's saved input for the project at `origin`. No two known projects
 *  share an origin (ARCH-PROTOCOL-007), so the origin names the project here
 *  as it does for the stored token. */
export function localInputStorage(origin: string): InputReloadStorage {
  const storage = browserInputReloadStorage(origin)
  return {
    ...storage,
    async load() {
      await adoptPathScope(origin)
      return await storage.load()
    },
  }
}
