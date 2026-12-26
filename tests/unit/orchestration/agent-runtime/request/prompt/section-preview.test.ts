import { describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { join } from "node:path"
import type { RunCapabilitySource } from "../../../../../../src/orchestration/agent-runtime/request/request-inputs.js"
import { previewPromptSections } from "../../../../../../src/orchestration/agent-runtime/loop/turn/preparation/section-preview.js"
import type { ResolvedRoles } from "../../../../../../src/orchestration/config/roles.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { changePromptSections, neededPromptSection, PROMPT_SECTION_SWITCHES, type PromptSectionPassage, type PromptSectionPreview, type PromptSectionSwitch } from "../../../../../../src/protocol/settings/prompt-sections.js"
import { runtimeQueryResultSchema } from "../../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { ASTRA, chatSource, openRun, role, SOL, startedAgent } from "./_prompt-section-fixtures.js"

const temporaryDirectory = temporaryDirectories()
/** A model that Flywheel holds no guidance for. */
const PLAIN = "plain-model"

/** The system prompt that the first request of the run that `source` describes sends. */
async function sentPrompt(source: RunCapabilitySource): Promise<string> {
  const scope = Scope.makeUnsafe("sequential")
  try {
    return await (await openRun(source, scope)).request()
  } finally {
    Effect.runSync(Scope.close(scope, Exit.void))
  }
}

/** `text` without its layout: a passage that leaves the prompt takes the blank lines and the rule beside it along. */
const words = (text: string): string => text.replace(/(?<=^|\s)---(?=\s|$)/g, " ").replace(/\s+/g, " ").trim()

/** `prompt` after each passage that it holds changed from its text while the switch is on to its text while it is off. */
function switchedOff(prompt: string, passages: readonly PromptSectionPassage[]): string {
  return passages.reduce((text, { on, off }) => text.replace(words(on), () => words(off)), words(prompt)).replace(/\s+/g, " ").trim()
}

const previewOf = (previews: readonly PromptSectionPreview[], id: PromptSectionSwitch): PromptSectionPreview => {
  const preview = previews.find((candidate) => candidate.id === id)
  if (!preview) throw new Error(`no preview of ${id}`)
  return preview
}
const passagesOf = (preview: PromptSectionPreview, reader: "chat" | "agents", model?: string): PromptSectionPassage[] => preview.texts
  .filter((text) => text.reader.kind === reader && (text.reader.kind === "chat" || text.reader.models === undefined || model === undefined || text.reader.models.includes(model)))
  .flatMap((text) => text.passages)

describe("the preview of the built-in instructions", () => {
  // PI-CAP-036: the preview is the difference that the switch makes, for the chat in front and for an agent that it
  // starts. The chat turned Finish without asking and Commit and push off before, and each preview still shows its text.
  for (const disabled of [[], ["autonomy", "publishing"]] as const) {
    describe(disabled.length === 0 ? "with every section on" : `with ${disabled.join(" and ")} off`, () => {
      const previews = previewPromptSections(chatSource({ disabled }))
      it.each(PROMPT_SECTION_SWITCHES.map(({ id }) => id))("shows exactly the text that the %s switch turns on and off", async (id) => {
        const preview = previewOf(await previews, id)
        // Worktrees works only while Commit and push is on, so its own effect shows with that switch on.
        const needed = neededPromptSection(id)
        const others = needed === undefined ? disabled : changePromptSections(disabled, { kind: "turn", id: needed, on: true })
        const on = { disabled: changePromptSections(others, { kind: "turn", id, on: true }) }
        const off = { disabled: changePromptSections(on.disabled, { kind: "turn", id, on: false }) }

        const chat = passagesOf(preview, "chat")
        expect(chat.length).toBeGreaterThan(0)
        const [chatOn, chatOff] = await Promise.all([sentPrompt(chatSource(on)), sentPrompt(chatSource(off))])
        for (const passage of chat) expect(words(chatOn)).toContain(words(passage.on))
        expect(switchedOff(chatOn, chat)).toBe(words(chatOff))
        expect(words(chatOff)).not.toBe(words(chatOn))

        for (const model of [SOL, ASTRA]) {
          const agents = passagesOf(preview, "agents", model)
          // One after the other: the agents of a running tree keep the selection that the tree started with.
          const agentOn = await sentPrompt(startedAgent(on, model))
          const agentOff = await sentPrompt(startedAgent(off, model))
          for (const passage of agents) expect(words(agentOn)).toContain(words(passage.on))
          expect(switchedOff(agentOn, [...chat, ...agents])).toBe(words(agentOff))
          // The chat's own passages stand once, under the chat.
          for (const passage of agents) expect(chat).not.toContainEqual(passage)
        }
      })
    })
  }

  it("names the models of the agents that get their own text, and gives the reason when nobody gets one", async () => {
    const mixed = await previewPromptSections(chatSource())
    // The answer crosses the wire whole.
    expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("promptSections"), { onExcessProperty: "error" })(JSON.parse(JSON.stringify(mixed)))).toEqual(mixed)
    expect(mixed.map(({ id }) => id)).toEqual(PROMPT_SECTION_SWITCHES.map(({ id }) => id))
    expect(previewOf(mixed, "model-tuning").texts.map(({ reader }) => reader)).toEqual([{ kind: "chat" }, { kind: "agents", models: [SOL] }, { kind: "agents", models: [ASTRA] }])
    // Agents that all read one text need no model beside it.
    expect(previewOf(mixed, "method").texts.map(({ reader }) => reader)).toEqual([{ kind: "chat" }, { kind: "agents" }])
    for (const preview of mixed) expect(preview.reason).toBeUndefined()

    const plain = await previewPromptSections(chatSource({ roles: new Map([role("chat", PLAIN)]) }))
    expect(previewOf(plain, "model-tuning")).toEqual({ id: "model-tuning", texts: [], reason: `Flywheel has no extra guidance for ${PLAIN}.` })
    const unserved = await previewPromptSections(chatSource({ roles: new Map() }))
    expect(previewOf(unserved, "model-tuning")).toEqual({ id: "model-tuning", texts: [], reason: "No model can serve this session now." })
    expect(passagesOf(previewOf(unserved, "method"), "chat").length).toBeGreaterThan(0)

    const shellless = await previewPromptSections(chatSource({ modules: composeFirstPartyModules(undefined, ["bash"]) }))
    for (const id of ["publishing", "worktrees"] as const) expect(previewOf(shellless, id)).toEqual({ id, texts: [], reason: "The shell tool is off, and this text is about work in a shell." })

    const own = temporaryDirectory("flywheel-own-doctrine-")
    await Bun.write(join(own, "engineering-doctrine.md"), "Write short functions.\n")
    const replaced = await previewPromptSections(chatSource({ userDataRoot: own }))
    for (const id of ["design", "writing", "logging"] as const) expect(previewOf(replaced, id)).toEqual({ id, texts: [], reason: "Your own engineering-doctrine.md file replaces this text." })

    const skillless = await previewPromptSections(chatSource({ modules: composeFirstPartyModules(undefined, ["skills", "subagents", "workflows"]) }))
    expect(previewOf(skillless, "worktrees")).toEqual({ id: "worktrees", texts: [], reason: "The skill that this text tells agents to load is not available." })
  })

  describe("names only the models that an agent of the chat can start on", () => {
    const chat = role("chat", SOL)
    const roles: ResolvedRoles = new Map([chat, role("workflow-agent", ASTRA)])
    /** The same roles after the person changed the chat's model for this session. */
    const edited: ResolvedRoles = new Map([...roles, [chat[0], { ...chat[1], settingScope: "session" }]])
    const withoutTypes = (source: RunCapabilitySource, types: readonly string[]): RunCapabilitySource => {
      const { captureRuntimeConfig } = source.options
      return { ...source, options: { ...source.options, captureRuntimeConfig: () => ({ ...captureRuntimeConfig(), moduleSections: { subagents: { disabled_types: types } } }) } }
    }
    const subagentless = composeFirstPartyModules(undefined, ["subagents"])
    const both = [{ kind: "agents", models: [SOL] }, { kind: "agents", models: [ASTRA] }] as const

    it.each([
      ["a general agent on the chat's and a workflow's agent on its own", chatSource({ roles }), both],
      ["no general agent while its type is off", withoutTypes(chatSource({ roles }), ["general"]), [{ kind: "agents" }]],
      ["no subagent while Subagents is off", chatSource({ roles, modules: subagentless }), [{ kind: "agents" }]],
      ["a workflow's agent on its own after a Chat edit of the session", chatSource({ roles: edited }), both],
    ] as const)("%s", async (_name, source, readers) => {
      const tuning = previewOf(await previewPromptSections(source), "model-tuning")
      expect(tuning.texts.map(({ reader }) => reader)).toEqual([{ kind: "chat" }, ...readers])
      // The text of the last reader is the one of the workflow's agents.
      const sent = await sentPrompt(startedAgent({}, ASTRA))
      for (const passage of tuning.texts.at(-1)?.passages ?? []) expect(words(sent)).toContain(words(passage.on))
    })
  })
})