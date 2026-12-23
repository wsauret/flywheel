import { expect, test } from "bun:test"
import { installedWorkspaceMigrations } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { workflowsModule } from "../../../../src/orchestration/modules/workflows.js"
import { subagentsModule } from "../../../../src/orchestration/modules/subagents.js"
import { learningModule } from "../../../../src/orchestration/modules/learning.js"

const catalog = [learningModule, subagentsModule, workflowsModule]

test("installed owner migrations retain the historical semantic order across catalog order", () => {
  expect(installedWorkspaceMigrations("stored-facts", false, catalog).map(({ order, label }) => [order, label])).toEqual([
    [10, "queue step skill ids"],
    [15, "retired self-review policy, refused rows"],
    [16, "retired child ask_user scope"],
    [17, "step row content ids"],
    [18, "loop body rows"],
    [19, "resume revert attempt ids"],
    [20, "context recipient step ids"],
    [40, "handoff filenames"],
    [80, "remove obsolete workflow prune evidence"],
    [90, "subagent prompts"],
    [100, "memory facts v4"],
    [110, "skill reach"],
  ])
})

test("overlay migration remains a separate pre-reader phase even with a live peer", () => {
  const overlays = installedWorkspaceMigrations("definition-overlays", false, catalog)
  expect(overlays.map(({ label }) => label)).toEqual(["legacy step catalog"])
  expect(installedWorkspaceMigrations("definition-overlays", true, catalog)).toEqual(overlays)
})

test("a live peer excludes only the migration that requires exclusive ownership", () => {
  const exclusive = installedWorkspaceMigrations("stored-facts", false, catalog)
  const shared = installedWorkspaceMigrations("stored-facts", true, catalog)
  expect(exclusive.filter((migration) => !shared.includes(migration)).map(({ label }) => label))
    .toEqual(["remove obsolete workflow prune evidence"])
  expect(shared.map(({ order }) => order)).toEqual([10, 15, 16, 17, 18, 19, 20, 40, 90, 100, 110])
})
