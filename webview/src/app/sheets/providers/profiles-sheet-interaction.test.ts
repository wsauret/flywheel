import assert from "node:assert/strict"
import { test } from "node:test"
import { mountProfileDeletion } from "./providers-sheet-loader-fixture.js"

const personal = { id: "personal", displayName: "Personal" }
const work = { id: "work", displayName: "Work" }
const profile = { ...personal, source: "default", availableProfiles: [personal, work] } as const
const preview = { kind: "fresh-default", source: personal } as const

test("Active profile asks where to apply a named or directly chosen profile before writing", async () => {
  for (const [label, scope] of [
    ["This session", { kind: "session", sessionId: "chat" }],
    ["New sessions", { kind: "defaults" }],
    ["Both", { kind: "defaults-and-session", sessionId: "chat" }],
  ] as const) {
    const mounted = mountProfileDeletion(preview, {
      profile, sessionId: "chat", defaults: { ...profile, ...work, source: "project", projectBinding: "work" },
      focus: label === "Both" ? { kind: "switch-profile", name: "wOrK" } : { kind: "pick-profile" },
    })
    try {
      await mounted.ready()
      if (label !== "Both") {
        assert.match(mounted.text(), /PersonalThis session/)
        assert.match(mounted.text(), /WorkNew sessions/)
        mounted.click("Work")
      }
      assert.equal(mounted.focused("This session"), true)
      assert.match(mounted.text(), /This session currently uses Personal/)
      assert.match(mounted.text(), /New sessionsCurrently Work/)
      assert.deepEqual(mounted.settings(), [])
      assert.match(mounted.text(), /New sessions in this project always use Work/)
      assert.doesNotMatch(mounted.text(), /Delete a profile/)
      mounted.click(label)
      await mounted.ready()
      assert.deepEqual(mounted.settings(), [{ kind: "set-profile", profileId: "work", scope }])
      assert.deepEqual(mounted.mutations(), [])
      assert.doesNotMatch(mounted.text(), /Use Work/)
    } finally { mounted.dispose() }
  }
})

test("Back restores focus to the chosen profile and lists both uses of the current one", async () => {
  const mounted = mountProfileDeletion(preview, { profile, sessionId: "chat", focus: { kind: "pick-profile" } })
  try {
    mounted.click("Work")
    mounted.click("Back")
    await mounted.ready()
    assert.equal(mounted.focused("Work"), true)
    assert.match(mounted.text(), /PersonalThis session · New sessions/)
    assert.deepEqual(mounted.settings(), [])
  } finally { mounted.dispose() }
})

test("an environment override prevents switching and managing profiles", () => {
  for (const focus of [undefined, { kind: "switch-profile", name: "Work" }] as const) {
    const mounted = mountProfileDeletion(preview, { focus, profile, sessionId: "chat", defaults: { ...profile, source: "environment" } })
    try {
      assert.match(mounted.text(), /Unset FLYWHEEL_AUTH_PROFILE/)
      assert.doesNotMatch(mounted.text(), /New profile|Delete a profile/)
      assert.deepEqual(mounted.settings(), [])
      assert.deepEqual(mounted.mutations(), [])
    } finally { mounted.dispose() }
  }
})

test("profile names save inline on Enter and blur, retain focus while saving, and restore after refusal", async () => {
  const pending = Promise.withResolvers<import("../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js").RuntimeAuthProfileMutationResult>()
  let response = pending.promise
  const mounted = mountProfileDeletion({ kind: "fresh-default", source: { id: "personal", displayName: "Personal" } }, { dispatch: () => response })
  try {
    const edit = mounted.elements().find(node => String(node.properties["aria-label"]).startsWith("Profile name:"))
    assert.ok(edit)
    const open = edit.properties.onClick
    if (typeof open === "function") open()
    await mounted.ready()
    const input = mounted.elements().find(node => node.properties["aria-label"] === "Profile name")
    assert.ok(input)
    const type = input.properties.onInput
    const key = input.properties.onKeyDown
    if (typeof type === "function") type({ currentTarget: { value: "Work" } })
    if (typeof key === "function") key({ key: "Enter", preventDefault() {}, stopPropagation() {} })
    assert.equal(mounted.mutations().length, 1)
    assert.equal(input.ownerDocument.activeElement, input)
    assert.equal(input.properties["aria-disabled"], true)
    assert.notEqual(input.properties.disabled, true)
    assert.equal(input.properties["aria-busy"], true)
    assert.doesNotMatch(mounted.text(), /Saving/, "a line that comes and goes would move the rows below")
    assert.equal(input.properties.value, "Work")
    assert.ok(!mounted.buttonLabels().includes("Save"))
    pending.resolve({ ok: false, error: "Rename refused" })
    await mounted.reported
    await mounted.ready()
    assert.match(mounted.reports().at(-1)!.message, /Rename refused/)
    assert.ok(mounted.elements().includes(edit))
    assert.match(String(edit.properties["aria-label"]), /Personal/)
    response = Promise.resolve({ id: "personal" })
    const reopen = edit.properties.onClick
    if (typeof reopen === "function") reopen()
    await mounted.ready()
    const second = mounted.elements().find(node => node.properties["aria-label"] === "Profile name")
    const change = second?.properties.onInput
    const blur = second?.properties.onBlur
    if (typeof change === "function") change({ currentTarget: { value: "Personal work" } })
    if (typeof blur === "function") blur()
    await mounted.ready()
    assert.deepEqual(mounted.mutations().at(-1), { type: "auth.profile.rename", scope: { kind: "defaults" }, id: "personal", displayName: "Personal work" })
  } finally { mounted.dispose() }
})

test("creating a profile selects only the chosen scope and preserves refusals and warnings", async () => {
  for (const result of [{ id: "work", warning: "This project still uses Personal." }, { ok: false, error: "Profile action refused" }] as const) {
    const mounted = mountProfileDeletion(preview, { profile, sessionId: "chat", dispatch: async () => result })
    try {
      mounted.click("New profile")
      const input = mounted.elements().find(node => node.properties["aria-label"] === "New profile")
      assert.ok(input)
      assert.equal(mounted.disabled("Continue"), true)
      assert.doesNotMatch(mounted.text(), /A profile needs a name/)
      const type = input.properties.onInput
      if (typeof type === "function") type({ currentTarget: { value: " " } })
      assert.match(mounted.text(), /A profile needs a name/)
      if (typeof type === "function") type({ currentTarget: { value: "Created" } })
      assert.equal(mounted.disabled("Continue"), false)
      mounted.click("Continue")
      await mounted.ready()
      assert.deepEqual(mounted.mutations(), [])
      mounted.click("This session")
      await mounted.reported
      await mounted.ready()
      assert.equal(mounted.text().includes("Create and use Created"), "error" in result)
      assert.deepEqual(mounted.mutations(), [{ type: "auth.profile.create", displayName: "Created", scope: { kind: "session", sessionId: "chat" } }])
      assert.deepEqual(mounted.reports().map(({ severity }) => severity), ["warning"])
      assert.ok(mounted.reports()[0]!.message.includes(result.warning ?? result.error))
    } finally { mounted.dispose() }
  }
})

test("profile deletion requires a choice and retains the source and choice for retry", async () => {
  const mounted = mountProfileDeletion({ kind: "choose", source: { id: "work", displayName: "Work" }, candidates: [{ id: "personal", displayName: "Personal" }, { id: "other", displayName: "Other" }] })
  try {
    mounted.click("Delete a profile")
    mounted.click("Work")
    await mounted.ready()
    assert.equal(mounted.disabled("Delete"), true)
    assert.equal(mounted.focused("Cancel"), true)
    mounted.blur("Cancel")
    mounted.choose("personal")
    await mounted.ready()
    // Choosing a successor keeps the person on the choice.
    assert.equal(mounted.focused("Cancel"), false)
    mounted.fail(true)
    const buttons = () => ["Cancel", "Delete"].map((label) => mounted.elements().find((node) => node.tag === "button" && node.textContent === label))
    const [cancel, remove] = buttons()
    assert.ok(cancel && remove)
    remove.focus()
    mounted.click("Delete")
    assert.ok(buttons()[0] === cancel && buttons()[1] === remove, "the pressed button stays while the delete runs")
    assert.equal(remove.properties["aria-busy"], true)
    assert.equal(cancel.properties["aria-disabled"], true)
    mounted.click("Cancel")
    mounted.click("Delete")
    assert.match(mounted.text(), /Delete Work/)
    mounted.retireSource()
    await mounted.ready()
    assert.equal(mounted.mutations().length, 1)
    assert.match(mounted.text(), /cleanup failed/)
    assert.ok(buttons()[0] === cancel && buttons()[1] === remove)
    assert.equal(remove.ownerDocument.activeElement, remove, "a refusal leaves the focus on the pressed button")
    assert.equal(remove.properties["aria-busy"], undefined)
    assert.match(mounted.text(), /Delete Work/)
    mounted.fail(false)
    mounted.click("Delete")
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), Array.from({ length: 2 }, () => ({ type: "auth.profile.delete", scope: { kind: "defaults" }, id: "work", successorId: "personal" })))
    assert.doesNotMatch(mounted.text(), /Delete Work/)
  } finally { mounted.dispose() }
})

test("last and automatic profile deletion submit exact owner targets, while cancel does not mutate", async () => {
  for (const kind of ["fresh-default", "automatic"] as const) {
    const mounted = mountProfileDeletion(kind === "fresh-default" ? { kind, source: { id: "default", displayName: "Default" } } : { kind, source: { id: "default", displayName: "Default" }, successor: { id: "personal", displayName: "Personal" } })
    try {
      mounted.click("Delete a profile")
      mounted.click("Default")
      await mounted.ready()
      assert.match(mounted.text(), kind === "fresh-default" ? /fresh Default/ : /Sessions will move to Personal/)
      mounted.click("Cancel")
      assert.equal(mounted.mutations().length, 0)
      mounted.click("Delete a profile")
      mounted.click("Default")
      await mounted.ready()
      mounted.click("Delete")
      await mounted.ready()
      assert.deepEqual(mounted.mutations(), [{ type: "auth.profile.delete", scope: { kind: "defaults" }, id: "default", successorId: kind === "fresh-default" ? null : "personal" }])
    } finally { mounted.dispose() }
  }
})

test("profile preview can be cancelled before settlement and retried after failure", async () => {
  const mounted = mountProfileDeletion({ kind: "fresh-default", source: { id: "default", displayName: "Default" } })
  try {
    mounted.click("Delete a profile")
    mounted.click("Default")
    assert.equal(mounted.disabled("Delete"), true)
    mounted.click("Cancel")
    await mounted.ready()
    assert.doesNotMatch(mounted.text(), /Delete Default/)
    mounted.failPreview(true)
    mounted.click("Delete a profile")
    mounted.click("Default")
    await mounted.ready()
    assert.match(mounted.text(), /preview unavailable/)
    assert.equal(mounted.disabled("Delete"), true)
    const remove = mounted.elements().find((node) => node.tag === "button" && node.textContent === "Delete")
    mounted.failPreview(false)
    mounted.click("Retry")
    await mounted.ready()
    assert.ok(mounted.elements().includes(remove!), "a new preview enables the same button")
    assert.equal(mounted.disabled("Delete"), false)
    assert.equal(mounted.mutations().length, 0)
  } finally { mounted.dispose() }
})
