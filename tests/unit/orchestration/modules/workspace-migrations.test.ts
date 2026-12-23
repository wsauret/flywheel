import { expect, test } from "bun:test"
import { installedWorkspaceMigrations } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { projectNotificationsModule } from "../../../../src/orchestration/modules/project-notifications/module.js"
import { learningModule } from "../../../../src/orchestration/modules/learning.js"

const catalog = [learningModule, projectNotificationsModule]

test("startup recovery follows semantic order regardless of catalog order", () => {
  expect(installedWorkspaceMigrations("startup-recovery", false, catalog).map(({ label }) => label))
    .toEqual(["project notification history", "Markdown memory files"])
})

test("a live peer excludes only the migration that requires exclusive ownership", () => {
  expect(installedWorkspaceMigrations("startup-recovery", true, catalog).map(({ label }) => label)).toEqual(["Markdown memory files"])
  expect(installedWorkspaceMigrations("stored-facts", true, catalog)).toEqual(installedWorkspaceMigrations("stored-facts", false, catalog))
})
