import type { StartupDirectories } from "../../infra/platform/files/directory-authorities.js"
import { usageError } from "../../infra/diagnostics/usage-error.js"
import type { ExternalUrlOpener } from "../../infra/substrate/output/notify/open-external-url.js"
import { projectFailureText } from "../../protocol/client/copy/start-failure-copy.js"
import type { AccountRuntimeAttach } from "../account-service/runtime-attach.js"

export const WEB_USAGE = `Usage: flywheel web

Open this account's projects in the local browser. That browser can then open
them again from a bookmark.

Options:
  -h, --help    Show this help and exit.`

export interface WebCommandDependencies {
  readonly log: (message: string) => void
  readonly error: (message: string) => void
}

const defaultDependencies: WebCommandDependencies = { log: console.log, error: console.error }

/** Ensures the resident account service and opens its project list, through
 *  a link that lets one browser in once. */
export async function runWeb(
  args: readonly string[],
  _directories: StartupDirectories,
  attach: AccountRuntimeAttach,
  openBrowser: ExternalUrlOpener,
  dependencies: WebCommandDependencies = defaultDependencies,
): Promise<void> {
  const unexpected = args[0]
  if (unexpected !== undefined) {
    dependencies.error(usageError(`Unknown web argument: ${unexpected}`, "flywheel web"))
    process.exitCode = 1
    return
  }

  await attach.ensure(() => {})
  let link: string
  // The service opens the project and its web client before it answers, so
  // a project that cannot serve the page is named here and no browser opens.
  try {
    link = await attach.openProject()
  } catch (error) {
    dependencies.error(`flywheel web: ${projectFailureText(error)}`)
    process.exitCode = 1
    return
  }
  if (await openBrowser(link)) dependencies.log(`Opened ${new URL("/", link).href} in your browser.`)
  else {
    dependencies.log(link)
    dependencies.error("Could not open the browser. Open the URL above manually. It works once, for a few minutes.")
  }
}
