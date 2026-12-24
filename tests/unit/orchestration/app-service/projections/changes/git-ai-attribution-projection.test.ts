import { describe, expect, test } from "bun:test"
import type { OwnedCommandRunner } from "../../../../../../src/infra/owned-command.js"
import { createGitAiAttributionService } from "../../../../../../src/orchestration/agent-runtime/git-ai-attribution-service.js"
import { createGitAiAttributionProjection } from "../../../../../../src/orchestration/app-service/projections/changes/git-ai-attribution-projection.js"

const result = { exitCode: 0, timedOut: false, stdoutBytes: new Uint8Array(), stdout: "", stderr: "" } as const

describe("git AI attribution projection", () => {
  test("publishes availability on its own workspace cursor", async () => {
    const patches: unknown[] = []
    const run: OwnedCommandRunner = async () => result
    const service = createGitAiAttributionService({ runOwnedCommand: run, runDaemonizingCommand: async () => 0, resolveExecutable: () => "git-ai" })
    const projection = createGitAiAttributionProjection({ service, publish: (patch) => patches.push(patch) })

    expect(projection.view()).toEqual({ kind: "checking" })
    await expect(projection.check()).resolves.toEqual({ kind: "available" })
    expect(projection.view()).toEqual({ kind: "available" })
    expect(patches).toEqual([
      { cursor: { scope: "workspace", domain: "gitAiAttribution" }, payload: { kind: "gitAiAttribution.changed", status: { kind: "available" } } },
    ])
    projection.dispose()
    await service.dispose()
  })
})
