import { errorMessage } from "../../infra/diagnostics/error-message.js"
import type { DoctorSection } from "../../protocol/commands/command-catalog-protocol-types.js"
import type { FirstPartyModuleComposition } from "../module-contract/module-catalog.js"
import type { CommandHost } from "./definitions/commands/command-host.js"

/** One section of the `/doctor` report: what a module checks about its own setup, such as an external program it
 *  runs or the library it reads. */
export interface ModuleHealthCheck {
  readonly title: string
  readonly check: (host: ModuleHealthHost) => Promise<ModuleHealthReport>
}

/** What a health check can read: the project's directories, the auth profile that new sessions use, and the
 *  process runner, which is absent in a composition that owns no launcher. */
type ModuleHealthHost = Pick<CommandHost, "directories" | "authDirectory" | "runOwnedCommand">

export type ModuleHealthReport = Omit<DoctorSection, "title">

/** Run enabled checks independently. Stable sorting keeps publication order within each group. */
export async function doctorReport(host: ModuleHealthHost, modules: FirstPartyModuleComposition): Promise<readonly DoctorSection[]> {
  const checks = modules.contributions.flatMap((item) => item.domain === "health" ? [item.value] : [])
  const sections = await Promise.all(checks.map(async ({ title, check }) => {
    try {
      return { title, ...await check(host) }
    } catch (error) {
      return { title, attention: true, findings: [`The check failed: ${errorMessage(error)}`], details: [] }
    }
  }))
  return sections.sort((a, b) => Number(b.attention) - Number(a.attention))
}
