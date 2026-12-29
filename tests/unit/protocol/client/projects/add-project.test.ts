import { expect, test } from "bun:test"
import { addProjectSections, offersInSearch, type ProjectOffer } from "../../../../../src/protocol/client/projects/add-project.js"

test("a name search ranks listed and unlisted projects together, but a session search skips listed projects", () => {
  const offers: ProjectOffer[] = [
    { id: "1", kind: "used", name: "data-import", lastActiveAt: 2 },
    { id: "2", kind: "new", name: "data-source", lastActiveAt: 9 },
    { id: "3", kind: "listed", name: "my-data", lastActiveAt: 3 },
    { id: "4", kind: "used", name: "data-tools", lastActiveAt: 5 },
    { id: "5", kind: "new", name: "metadata", lastActiveAt: 10 },
  ]
  expect(addProjectSections(offers, "DaT").map(group => [group.heading, group.rows.map(row => row.name)])).toEqual([
    ["Projects", ["data-tools", "my-data", "data-import"]],
    ["Create new project", ["data-source"]],
  ])
  expect(offersInSearch(offers, "dat").map(row => row.choice.id)).toEqual(["4", "1", "2"])
})
