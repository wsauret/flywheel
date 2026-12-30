import { describe, expect, test } from "bun:test"
import { awaitedWorkStep, workingStep, type AwaitedWorkReading } from "../../../../../../src/orchestration/app-service/projections/catalog/working-step.js"

const words = (reading: Partial<AwaitedWorkReading>) => awaitedWorkStep({ agents: 0, workflows: 0, commands: 0, replies: 0, activity: undefined, name: undefined, ...reading })

describe("the words of a working row", () => {
  test.each<[string, Partial<AwaitedWorkReading>, string | undefined]>([
    ["what the agents do now, before a name", { agents: 2, activity: "Reading the watcher tests", name: "Audit the feed" }, "2 agents: Reading the watcher tests"],
    ["one name while no agent shows any activity", { agents: 2, name: "Warn when fseventsd breaks" }, "2 agents: Warn when fseventsd breaks"],
    ["each kind of work before the detail", { agents: 1, workflows: 2, commands: 1, name: "Run the unit tests" }, "1 agent, 2 workflows, 1 command: Run the unit tests"],
    ["the count of one kind", { commands: 1 }, "Waiting on 1 command"],
    ["the count of two kinds", { agents: 2, commands: 1 }, "Waiting on 2 agents and 1 command"],
    ["the count of three kinds", { agents: 1, workflows: 1, commands: 2 }, "Waiting on 1 agent, 1 workflow and 2 commands"],
    ["the count when the name is blank", { agents: 1, name: " \n " }, "Waiting on 1 agent"],
    ["the reply wait when nothing else is awaited", { replies: 2 }, "Waiting for message response"],
    ["the other work when a reply is awaited too", { agents: 1, replies: 1 }, "Waiting on 1 agent"],
    ["nothing when nothing is awaited", {}, undefined],
  ])("say %s", (_case, reading, expected) => { expect(words(reading)).toBe(expected) })

  test.each<[string, Parameters<typeof workingStep>[0], string | undefined]>([
    ["its own turn's activity before what it waits on", { step: "Writing the plan", awaited: "Waiting on 1 agent", turnRuns: true }, "Writing the plan"],
    ["what it waits on, also while a turn runs", { step: undefined, awaited: "Waiting on 1 agent", turnRuns: true }, "Waiting on 1 agent"],
    ["Thinking while its turn has shown nothing", { step: undefined, awaited: undefined, turnRuns: true }, "Thinking"],
    ["nothing at rest", { step: undefined, awaited: undefined, turnRuns: false }, undefined],
  ])("give a chat %s", (_case, input, expected) => { expect(workingStep(input)).toBe(expected) })
})
