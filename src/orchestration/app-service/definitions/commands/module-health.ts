import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { DoctorSection } from "../../../../protocol/commands/command-catalog-protocol-types.js"
import type { FirstPartyModuleComposition } from "../../../module-contract/module-catalog.js"
import type { RuntimeConfigSnapshot } from "../../../config/runtime-config-owner.js"
import type { CommandHost } from "./command-host.js"

/** One section of the `/doctor` report: what a module checks about its own setup, such as an external program it
 *  runs or the library it reads. */
export interface ModuleHealthCheck {
  readonly title: string
  readonly check: (host: ModuleHealthHost) => Promise<ModuleHealthReport>
}

/** What a health check can read: the project's directories, the auth profile that new sessions use, and the
 *  process runner, which is absent in a composition that owns no launcher. */
type ModuleHealthHost = Pick<CommandHost, "directories" | "authDirectory" | "runOwnedCommand">

type DoctorConfig = Pick<RuntimeConfigSnapshot, "status" | "projectStatus" | "warnings">

export type ModuleHealthReport = Omit<DoctorSection, "title">

/** What the person must repair in the configuration files (PI-CAP-011). The warnings of a faulty account file come from
 *  its last valid text, so only its fault is stated. */
function configurationSections({ status, projectStatus, warnings }: DoctorConfig): readonly DoctorSection[] {
  const faults = [status, projectStatus].flatMap((file) => file?.kind === "malformed" ? [file.message] : [])
  const findings = [...faults, ...(status.kind === "malformed" ? [] : warnings)].flatMap((text) => text.split("\n").filter((line) => line !== ""))
  return findings.length === 0 ? [] : [{ title: "Configuration", attention: true, findings, details: [] }]
}

/** The faults of the configuration files, then every enabled module's check, each run independently. Stable sorting
 *  keeps that order within each group. */
export async function doctorReport(host: ModuleHealthHost, modules: FirstPartyModuleComposition, config: DoctorConfig): Promise<readonly DoctorSection[]> {
  const checks = modules.contributions.flatMap((item) => item.domain === "health" ? [item.value] : [])
  const sections = await Promise.all(checks.map(async ({ title, check }) => {
    try {
      return { title, ...await check(host) }
    } catch (error) {
      return { title, attention: true, findings: [`The check failed: ${errorMessage(error)}`], details: [] }
    }
  }))
  return [...configurationSections(config), ...sections].sort((a, b) => Number(b.attention) - Number(a.attention))
}
