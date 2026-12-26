import type { ChildExecutionResources } from "../../chat/children/child-execution-resources.js"
import type { ForegroundBashHoldController } from "../../session/control/background-work/foreground-bash-hold.js"

/** Runs each release in order, also after one failed, so no failure leaves a later resource open. Resolves to the failures. */
export async function settlementFailures(releases: readonly (() => void | Promise<void>)[]): Promise<unknown[]> {
  const failures: unknown[] = []
  for (const release of releases) {
    try { await release() } catch (error) { failures.push(error) }
  }
  return failures
}

/** Closes what one agent of a workflow holds, then makes its session inactive. Rejects with every failure. */
export async function settleMember(resources: ChildExecutionResources, foreground: ForegroundBashHoldController, deactivate: () => Promise<void>): Promise<void> {
  const failures = await settlementFailures([() => foreground.awaitSettlement(), () => foreground.dispose(), () => resources.settle(), deactivate])
  if (failures.length > 0) throw new AggregateError(failures, "Workflow member settlement failed")
}
