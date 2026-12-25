import { afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { RunCapabilitySource } from "../../../../../../src/orchestration/agent-runtime/request/request-inputs.js"
import { chatSource, openRun, prestartHost, SOL, startedAgent } from "./_prompt-section-fixtures.js"

const scopes: Scope.Closeable[] = []
const closeRuns = (): void => { for (const scope of scopes.splice(0)) Effect.runSync(Scope.close(scope, Exit.void)) }
afterEach(closeRuns)

const openScope = (): Scope.Closeable => {
  const scope = Scope.makeUnsafe("sequential")
  scopes.push(scope)
  return scope
}
const open = (source: RunCapabilitySource) => openRun(source, openScope())

// PI-CAP-037 and ARCH-CONTEXT-044.
describe("a changed selection of instruction sections", () => {
  it("applies to an open chat from the person's next message, and gives the earlier bytes again when it is turned back", async () => {
    let disabled: readonly string[] = []
    const chat = await open(chatSource({ disabled: () => disabled }))
    const before = await chat.request()
    expect(before).toContain("ELEGANCE:")

    disabled = ["design"]
    // The turn that runs keeps its instructions.
    expect(await chat.request()).toBe(before)
    chat.personTurn()
    const after = await chat.request()
    expect(after).not.toContain("ELEGANCE:")
    expect(after).toContain("WRITING:")

    disabled = []
    chat.personTurn()
    expect(await chat.request()).toBe(before)
  })

  it("leaves a running tree of agents its instructions, and reaches the tree that starts after it", async () => {
    let disabled: readonly string[] = []
    const setup = { disabled: () => disabled }
    const first = await open(startedAgent(setup, SOL))
    const before = await first.request()
    expect(before).toContain("ELEGANCE:")

    disabled = ["design"]
    expect(await first.request()).toBe(before)
    // An agent that starts while the tree runs shares its prompt.
    expect(await (await open(startedAgent(setup, SOL))).request()).toBe(before)

    closeRuns()
    expect(await (await open(startedAgent(setup, SOL))).request()).not.toContain("ELEGANCE:")
  })

  // ARCH-CONTEXT-051: a chat tree keeps one selection, so an agent gets the one of the turn that starts it.
  it("gives an agent that starts during a turn the instructions of that turn, and the next turn's agents the change", async () => {
    let disabled: readonly string[] = []
    const setup = { disabled: () => disabled }
    const chat = await open(chatSource(setup))
    expect(await chat.request()).toContain("ELEGANCE:")
    disabled = ["design"]
    const started = openScope()
    expect(await (await openRun(startedAgent(setup, SOL), started)).request()).toContain("ELEGANCE:")
    Effect.runSync(Scope.close(started, Exit.void))

    chat.personTurn()
    disabled = []
    const next = await open(startedAgent(setup, SOL))
    expect(await next.request()).not.toContain("ELEGANCE:")
    expect(await chat.request()).not.toContain("ELEGANCE:")
  })

  it("reaches the agents of a chat that a client shows, whose host started before the change", async () => {
    let disabled: readonly string[] = []
    const setup = { disabled: () => disabled }
    await prestartHost(setup, openScope())
    disabled = ["design"]
    await open(chatSource(setup))
    expect(await (await open(startedAgent(setup, SOL))).request()).not.toContain("ELEGANCE:")
  })

  it("follows the setting again once the chat's run ended", async () => {
    let disabled: readonly string[] = []
    const setup = { disabled: () => disabled }
    await open(chatSource(setup))
    closeRuns()
    disabled = ["design"]
    expect(await (await open(startedAgent(setup, SOL))).request()).not.toContain("ELEGANCE:")
  })
})
