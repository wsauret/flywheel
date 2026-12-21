import assert from "node:assert/strict"
import { test } from "node:test"
import { mountComposerSubmission } from "../composer-submission-loader-fixture.js"

test("a touch prompt corrects messages by default, pauses for commands, and refreshes only an open keyboard", async () => {
  const mounted = mountComposerSubmission({ touch: true })
  const toggle = () => mounted.elements().find(node => node.tag === "button" && node.properties["aria-label"] === "Autocorrect")
  try {
    const field = mounted.field()
    const corrects = () => field.properties.autocorrect
    const refreshes = () => Number(field.properties.blurs ?? 0)
    assert.equal(corrects(), "on")
    assert.equal(field.properties.autocapitalize, "off")
    assert.equal(field.properties.spellcheck, false)
    assert.equal(toggle()?.properties["aria-pressed"], true)

    // A closed keyboard takes the new traits when it opens; nothing opens it.
    field.blur()
    const closed = refreshes()
    mounted.type("/status")
    assert.equal(corrects(), "off")
    assert.equal(toggle()?.properties["aria-pressed"], false)
    assert.equal(toggle()?.properties.disabled, true, "a command pauses the toggle without changing the choice")
    await mounted.settle()
    assert.equal(refreshes(), closed)
    assert.notEqual(field.ownerDocument.activeElement, field)
    mounted.type("")
    assert.equal(corrects(), "on")
    assert.equal(toggle()?.properties.disabled, false)
    assert.equal(toggle()?.properties["aria-pressed"], true)

    // Commands opens the keyboard with the command's traits, so it needs no refresh.
    mounted.elements().find(node => node.properties.class === "composer-slash")?.click()
    assert.equal(mounted.text(), "/")
    await mounted.settle()
    assert.equal(refreshes(), closed)
    assert.equal(field.ownerDocument.activeElement, field)
    mounted.type("")
    await mounted.settle()
    assert.equal(refreshes(), closed + 1)

    mounted.type("! git status")
    assert.equal(corrects(), "off")
    assert.equal(toggle(), undefined, "the shell's own controls take the strip")
    await mounted.settle()
    assert.equal(refreshes(), closed + 2)
    assert.equal(field.ownerDocument.activeElement, field)
    assert.deepEqual(field.properties.focusOptions, { preventScroll: true })

    mounted.selectText(6, 12)
    mounted.key("Escape")
    assert.equal(mounted.text(), "git status")
    assert.equal(corrects(), "on")
    await mounted.settle()
    assert.equal(refreshes(), closed + 3)
    assert.equal(field.ownerDocument.activeElement, field)
    assert.deepEqual(field.properties.focusOptions, { preventScroll: true }, "the field returns on the next frame, after Back to chat focused it")
    assert.deepEqual(mounted.selection(), [4, 10], "Back to chat keeps its adjusted selection through the refresh")

    toggle()?.click()
    assert.equal(corrects(), "off")
    assert.equal(toggle()?.properties["aria-pressed"], false)
    await mounted.settle()
    assert.equal(refreshes(), closed + 4)
    assert.equal(mounted.text(), "git status")
    assert.deepEqual(mounted.selection(), [4, 10])
    toggle()?.click()
    assert.equal(corrects(), "on")
    await mounted.settle()
    assert.equal(refreshes(), closed + 5)

    // Words that start with a slash and carry a file are a message.
    await mounted.attach("note.txt")
    mounted.type("/status of the build")
    assert.equal(corrects(), "on")
    mounted.remove("note.txt")
    assert.equal(corrects(), "off")
    await mounted.settle()
    assert.equal(refreshes(), closed + 6)

    // The reader moves on before the keyboard comes back: nothing pulls focus back.
    mounted.type("")
    await Promise.resolve()
    assert.equal(refreshes(), closed + 7)
    toggle()?.focus()
    await mounted.settle()
    assert.equal(field.ownerDocument.activeElement, toggle())

    mounted.openStoppedSubagent()
    assert.equal(toggle(), undefined, "a read-only view has no message to correct")
  } finally { mounted.dispose() }
})

test("a touch prompt keeps this browser's Autocorrect choice across reloads, and for the page when storage is denied", () => {
  class DeniedStorage extends Map<string, string> {
    override get(): never { throw new DOMException("Storage is denied", "SecurityError") }
    override set(): never { throw new DOMException("Storage is denied", "SecurityError") }
  }
  const traits = (mounted: ReturnType<typeof mountComposerSubmission>) => ({
    autocorrect: mounted.field().properties.autocorrect,
    pressed: mounted.elements().find(node => node.tag === "button" && node.properties["aria-label"] === "Autocorrect")?.properties["aria-pressed"],
  })
  const toggle = (mounted: ReturnType<typeof mountComposerSubmission>) => mounted.elements().find(node => node.tag === "button" && node.properties["aria-label"] === "Autocorrect")?.click()
  const storage = new Map<string, string>()
  for (const on of [true, false]) {
    const mounted = mountComposerSubmission({ touch: true, storage })
    try {
      assert.deepEqual(traits(mounted), { autocorrect: on ? "on" : "off", pressed: on })
      toggle(mounted)
      assert.deepEqual(traits(mounted), { autocorrect: on ? "off" : "on", pressed: !on })
    } finally { mounted.dispose() }
  }
  const desktop = mountComposerSubmission({ storage })
  try {
    assert.deepEqual(traits(desktop), { autocorrect: "off", pressed: undefined })
  } finally { desktop.dispose() }
  const denied = mountComposerSubmission({ touch: true, storage: new DeniedStorage() })
  try {
    assert.deepEqual(traits(denied), { autocorrect: "on", pressed: true })
    toggle(denied)
    assert.deepEqual(traits(denied), { autocorrect: "off", pressed: false })
  } finally { denied.dispose() }
})
