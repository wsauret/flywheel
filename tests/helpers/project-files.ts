import { createProjectFiles } from "../../src/tui/hooks/composer/create-project-files.js"
import type { ProjectFiles } from "../../src/tui/components/composer/composer-types.js"
import { fakeLanes } from "./fake-lanes.js"
import { runtimeQuery } from "./runtime-dispatch.js"

/** The production reader of `@` queries, without its debounce, over a runtime that lists `answer`'s paths. A path that
 *  ends with a slash is a folder. */
export function projectFilesFrom(answer: (query: string) => Promise<readonly string[]> = async () => []): ProjectFiles {
  const query = runtimeQuery({
    projectFiles: async ({ request }) => {
      const entries = (await answer(request.query)).map((path) => ({ path: path.replace(/\/$/, ""), directory: path.endsWith("/") }))
      return { entries, total: entries.length }
    },
  })
  return (typed) => createProjectFiles({ query, onLane: fakeLanes().onLane }, typed, 0)
}
