import { expect, it } from "bun:test"

import type { ProjectOffers } from "../../../../../src/protocol/client/projects/add-project.js"
import { fakeAccountProjects, projectRow } from "../../../../helpers/account-projects.js"
import { publishedCommands } from "../../../../helpers/command-catalog.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { ALPHA, BETA, handed, opens, terminals, waitUntil } from "./_terminal-shell-fixtures.js"

const terminal = terminals()
const directory = temporaryDirectories()

it("keeps the Projects view of the terminal when another project comes to the front, and starts a chat in the project that it selects", async () => {
  const account = fakeAccountProjects()
  const t = await terminal(({ alpha }) => {
    alpha.queries.commandCatalog = async () => ({ revision: 1, builtInCommands: publishedCommands(), offCommands: [], snapshotPosition: 0 })
  }, { ...handed, places: handed.places.map((place) => ({ ...place, drafts: {} })) }, undefined, account.service, directory("terminal-projects-"))
  await t.mockInput.pasteBracketedText("/help")
  await t.settle()
  t.mockInput.pressEnter()
  await waitUntil(t, "/doctor")
  await t.mockInput.pasteBracketedText("/projects")
  await waitUntil(t, "> /projects")
  t.mockInput.pressEnter()
  await waitUntil(t, "Reading the projects")
  account.list(projectRow(ALPHA, { label: "alpha", lastUsedAt: 2 }), projectRow(BETA, { label: "beta" }))
  t.projects.places.setFront({ project: BETA, target: { kind: "session", sessionId: "same" } })
  await waitUntil(t, "Enter starts a session in alpha.")
  t.mockInput.pressArrow("down")
  t.mockInput.pressEnter()
  await t.settle()
  expect(t.screen()).not.toContain("Enter starts a session")
  expect(account.open()).toBe(0)
  expect([opens(t.alpha.commands), opens(t.beta.commands)]).toEqual([0, 1])
})

it("enters Add project from /projects and retries an unreadable list", async () => {
  let reads = 0
  const account = fakeAccountProjects()
  const offers: ProjectOffers = {
    read: async () => {
      if (++reads === 1) throw new Error("offline")
      return [{ kind: "used", name: "restored", id: "r" }]
    },
    add: async () => ({ kind: "added", project: BETA }),
  }
  const t = await terminal(({ alpha }) => {
    alpha.queries.commandCatalog = async () => ({ revision: 1, builtInCommands: publishedCommands(), offCommands: [], snapshotPosition: 0 })
  }, { ...handed, places: handed.places.map((place) => ({ ...place, drafts: {} })) }, undefined, { ...account.service, offers }, directory("terminal-add-project-"))
  await t.mockInput.pasteBracketedText("/projects")
  await waitUntil(t, "> /projects")
  t.mockInput.pressEnter()
  await waitUntil(t, "ctrl+a add project")
  t.mockInput.pressKey("a", { ctrl: true })
  await waitUntil(t, "Could not read the project list.")
  expect(account.open()).toBe(0)
  expect(t.screen()).toContain("Try again")
  t.mockInput.pressEnter()
  await waitUntil(t, "restored")
  expect(reads).toBe(2)
})
