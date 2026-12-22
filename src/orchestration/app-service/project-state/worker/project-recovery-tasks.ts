import type { ProjectStateResult, ProjectStateServed } from "../project-state-protocol.js"

/** Shares the individually scheduled repairs between background recovery and
 * the handoff duty. The duty joins outside the scheduler so the queued
 * repairs can yield to foreground work. */
export function createProjectRecoveryTasks(ports: {
  owedRecoveries(only?: { readonly handoffId: string }): readonly string[]
  settleRecovery(sessionIds: readonly string[]): Promise<void>
}, schedule: (run: () => Promise<void>) => Promise<ProjectStateServed>) {
  const tasks = new Map<string, Promise<ProjectStateServed>>()
  function repair(sessionId: string): Promise<ProjectStateServed> {
    const existing = tasks.get(sessionId)
    if (existing) return existing
    const task = schedule(() => ports.settleRecovery([sessionId])).finally(() => { tasks.delete(sessionId) })
    tasks.set(sessionId, task)
    return task
  }
  return {
    schedule(): void {
      for (const sessionId of ports.owedRecoveries()) void repair(sessionId)
    },
    async ready(handoffId: string): Promise<ProjectStateResult> {
      const results = await Promise.all(ports.owedRecoveries({ handoffId }).map(repair))
      return results.find(({ result }) => result.kind !== "ok")?.result ?? { kind: "ok" }
    },
  }
}
