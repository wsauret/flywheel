import { expect, test } from "bun:test"
import { changePromptSections, promptSectionsOff } from "../../../../src/protocol/settings/prompt-sections.js"

test("a section is off while the list names it or the section that it needs, and an unknown id turns nothing off", () => {
  expect(promptSectionsOff([])).toEqual([])
  expect(promptSectionsOff(["logging", "from-a-newer-build", "design"])).toEqual(["design", "logging"])
  expect(promptSectionsOff(["publishing"])).toEqual(["publishing", "worktrees"])
  expect(promptSectionsOff(["worktrees"])).toEqual(["worktrees"])
})

test("one edit changes only what the person did", () => {
  const list = ["from-a-newer-build", "worktrees"]
  // Commit and push off keeps the person's own choice of Worktrees, which returns with Commit and push.
  const withoutPublishing = changePromptSections(list, { kind: "turn", id: "publishing", on: false })
  expect(withoutPublishing).toEqual([...list, "publishing"])
  expect(changePromptSections(withoutPublishing, { kind: "turn", id: "publishing", on: true })).toEqual(list)
  expect(changePromptSections(withoutPublishing, { kind: "all-on" })).toEqual(["from-a-newer-build"])
  // An edit that changes nothing gives the list itself, so a client writes nothing.
  expect(changePromptSections(list, { kind: "turn", id: "worktrees", on: false })).toBe(list)
  expect(changePromptSections(list, { kind: "turn", id: "design", on: true })).toBe(list)
  const unknown = ["from-a-newer-build"]
  expect(changePromptSections(unknown, { kind: "all-on" })).toBe(unknown)
})