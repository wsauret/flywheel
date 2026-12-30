import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const fixture: typeof import("./app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })

test("a client that mounts for another project keeps the chosen theme until it reads the settings", async () => {
  const storage = new Map<string, string>()
  const opened = (settingsUnread: boolean) => fixture.mountAppReadiness({ phone: true, settingsUnread, storage })
  const left = opened(false)
  try {
    left.theme("dracula")
    await Bun.sleep(25)
  } finally { left.dispose() }

  const next = opened(true)
  try {
    const root = next.elements().find(node => String(node.properties.class).split(" ").includes("client"))
    assert.ok(root)
    assert.equal(root.properties["data-theme"], "named")
    assert.match(JSON.stringify(root.properties.style), /#282a36/)
    next.theme("dracula")
    await Bun.sleep(25)
    assert.deepEqual(next.themeBackgrounds, ["light-dark(#e9e9e3, #22232d)"])
    next.theme(undefined)
    await Bun.sleep(25)
    assert.equal(root.properties["data-theme"], undefined)
  } finally { next.dispose() }

  const cleared = opened(true)
  try {
    assert.deepEqual(cleared.themeBackgrounds, ["var(--fw-list-ground)"], "a theme that the person removed does not come back")
  } finally { cleared.dispose() }
})
