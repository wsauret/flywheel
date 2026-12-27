import { describe, expect, it } from "bun:test"
import { workflowAgentAddress } from "../../../../../../src/protocol/client/work/workflow/workflow-addresses.js"
import { workflowAgentModel } from "../../../../../../src/protocol/client/work/workflow/workflow-agent.js"
import { fourLaneControl, frontendView, phaseBindings, phaseControl, startNext, wideBindings } from "../../../../workflows/vm/_tree-fixtures.js"

const WIDE_GROUP = "input-mapped:node:1"
const wideStage = (ordinal: number, position: number) => `${WIDE_GROUP}:item:${ordinal}:phase:${position}`

/** Four items of a stream of two phases: t1 finished both, t2 runs its
 *  first, and t3 and t4 have not started. */
const fourItems = () => frontendView(fourLaneControl(), wideBindings)

describe("the address of an agent view's composer", () => {
  it("gives the composer of a running or waiting agent its item, and none to an agent of a finished item", () => {
    const view = fourItems()
    const address = (agentNodeId: string) => workflowAgentAddress(view, workflowAgentModel(view, { agentNodeId, follow: false })!)
    expect(address(wideStage(2, 1))).toEqual({ target: "t2", label: "Target 2 of the survey with a deliberately long descriptive title", placeholder: "Message Target 2 of the survey with a deliberately long descriptive title" })
    expect(address(wideStage(3, 2))).toEqual({ target: "t3", label: "Target 3 of the survey with a deliberately long descriptive title", placeholder: "Message Target 3 of the survey with a deliberately long descriptive title" })
    expect(address(wideStage(1, 2))).toBeUndefined()
    const duplicates = { ...view, tree: { ...view.tree, nodes: view.tree.nodes.map(node => node.kind === "agent" && node.item ? { ...node, item: { ...node.item, label: "Parser" } } : node) } }
    const model = workflowAgentModel(duplicates, { agentNodeId: wideStage(2, 1), follow: false })!
    expect(workflowAgentAddress(duplicates, model)).toEqual({ target: "t2", label: "Parser (t2)", placeholder: "Message Parser (t2)" })
    const phase = frontendView(startNext(phaseControl(true)), phaseBindings(true))
    const review = phase.tree.nodes.filter(({ kind }) => kind === "agent")[1]!.id
    expect(workflowAgentAddress(phase, workflowAgentModel(phase, { agentNodeId: review, follow: false })!)).toEqual({ target: "review", label: "review", placeholder: "Message review" })
  })
})
