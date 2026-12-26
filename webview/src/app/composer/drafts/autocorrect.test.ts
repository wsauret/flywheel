import assert from "node:assert/strict"
import { test } from "node:test"
import { mountComposerSubmission } from "../composer-submission-loader-fixture.js"

/** The keyboard follows focus: it stays open while focus moves between fields, and reads the traits of the field it lands on. */
function followKeyboard(mounted: ReturnType<typeof mountComposerSubmission>) {
  const field = mounted.field()
  const page = field.ownerDocument
  const traits = (node: typeof field) => ["autocorrect", "enterkeyhint", "autocapitalize", "spellcheck"].map(name => node.getAttribute(name))
  const refreshes: ReturnType<typeof traits>[] = []
  let previous = page.activeElement
  const follow = () => {
    const target = page.activeElement
    // Removing a field that holds focus closes the keyboard, so a refresh counts only while the temporary field is still in the page.
    if (target === field && previous?.tag === "textarea" && page.body.contains(previous)) refreshes.push(traits(previous))
    previous = target
  }
  page.addEventListener("focusin", follow)
  return {
    traits: () => traits(field),
    /** The traits the open keyboard was given since the last call, before any frame could paint without it. */
    async refreshed() {
      const blurs = field.properties.blurs
      await Promise.resolve()
      const seen = refreshes.splice(0)
      if (seen.length > 0) {
        assert.equal(page.activeElement, field)
        assert.deepEqual(field.properties.focusOptions, { preventScroll: true })
      }
      await mounted.settle()
      assert.equal(field.properties.blurs, blurs, "a refresh never blurs the field")
      assert.deepEqual(refreshes, [], "nothing is left for a later frame")
      assert.deepEqual(page.body.children, [])
      return seen
    },
    dispose: () => page.removeEventListener("focusin", follow),
  }
}

test("a touch prompt corrects messages by default, pauses for commands, and refreshes an open keyboard without closing it", async () => {
  const mounted = mountComposerSubmission({ touch: true })
  const toggle = () => mounted.elements().find(node => node.tag === "button" && node.properties["aria-label"] === "Autocorrect")
  const keyboard = followKeyboard(mounted)
  const message = ["on", "enter", "off", "false"]
  const slash = ["off", "send", "off", "false"]
  const shell = ["off", "go", "off", "false"]
  const uncorrected = ["off", "enter", "off", "false"]
  try {
    const field = mounted.field()
    assert.deepEqual(keyboard.traits(), message)
    assert.equal(toggle()?.properties["aria-pressed"], true)

    // A closed keyboard takes the new traits when it opens; nothing opens it.
    mounted.type("/status")
    assert.deepEqual(keyboard.traits(), slash)
    assert.equal(toggle()?.properties["aria-pressed"], false)
    assert.equal(toggle()?.properties.disabled, true, "a command pauses the toggle without changing the choice")
    assert.deepEqual(await keyboard.refreshed(), [])
    assert.notEqual(field.ownerDocument.activeElement, field)
    mounted.type("")
    assert.deepEqual(keyboard.traits(), message)
    assert.equal(toggle()?.properties.disabled, false)
    assert.equal(toggle()?.properties["aria-pressed"], true)

    // Commands opens the keyboard with the command's traits, so it needs no refresh.
    mounted.elements().find(node => node.properties.class === "composer-slash")?.click()
    assert.equal(mounted.text(), "/")
    assert.deepEqual(await keyboard.refreshed(), [])
    assert.equal(field.ownerDocument.activeElement, field)
    mounted.type("")
    assert.deepEqual(await keyboard.refreshed(), [message])

    mounted.type("! git status")
    assert.equal(toggle(), undefined, "the shell's own controls take the strip")
    assert.deepEqual(await keyboard.refreshed(), [shell])

    mounted.selectText(6, 12)
    mounted.key("Escape")
    assert.equal(mounted.text(), "git status")
    assert.deepEqual(await keyboard.refreshed(), [message])
    assert.deepEqual(mounted.selection(), [4, 10], "Back to session keeps its adjusted selection through the refresh")

    toggle()?.click()
    assert.equal(toggle()?.properties["aria-pressed"], false)
    assert.deepEqual(await keyboard.refreshed(), [uncorrected])
    assert.equal(mounted.text(), "git status")
    assert.deepEqual(mounted.selection(), [4, 10])

    // With corrections off, a command still changes the label of the Return key.
    mounted.type("/status")
    assert.deepEqual(await keyboard.refreshed(), [slash])
    mounted.type("! git status")
    assert.deepEqual(await keyboard.refreshed(), [shell])
    mounted.key("Escape")
    assert.deepEqual(await keyboard.refreshed(), [uncorrected])
    mounted.type("! git status")
    assert.deepEqual(await keyboard.refreshed(), [shell])
    mounted.type("git status")
    assert.deepEqual(await keyboard.refreshed(), [uncorrected])
    toggle()?.click()
    assert.deepEqual(await keyboard.refreshed(), [message])

    // Words that start with a slash and carry a file are a message.
    await mounted.attach("note.txt")
    mounted.type("/status of the build")
    assert.deepEqual(keyboard.traits(), message)
    mounted.remove("note.txt")
    assert.deepEqual(await keyboard.refreshed(), [slash])

    // The reader closes the keyboard or moves on: nothing pulls focus back.
    mounted.type("")
    field.blur()
    assert.deepEqual(await keyboard.refreshed(), [])
    assert.equal(field.ownerDocument.activeElement, null)
    field.focus()
    mounted.type("/status")
    toggle()?.focus()
    assert.deepEqual(await keyboard.refreshed(), [])
    assert.equal(field.ownerDocument.activeElement, toggle())

    mounted.openStoppedSubagent()
    assert.equal(toggle(), undefined, "a read-only view has no message to correct")
  } finally {
    keyboard.dispose()
    mounted.dispose()
  }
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
