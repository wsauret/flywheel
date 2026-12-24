import { spyOn } from "bun:test"
import { DebugLog } from "../../src/infra/diagnostics/debug-log.js"

/** Runs `start` and resolves when the breadcrumb pass that it requested has
 *  written its record, which is the last step of a pass. */
export async function breadcrumbPassOf(start: () => void | Promise<void>): Promise<void> {
  const recorded = Promise.withResolvers<void>()
  using _record = spyOn(DebugLog, "record").mockImplementation((record) => {
    if (record.type === "session.breadcrumbs.swept") recorded.resolve()
  })
  await start()
  await recorded.promise
}
