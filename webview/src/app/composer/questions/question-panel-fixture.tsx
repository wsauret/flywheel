import { createComponent, createRoot, createSignal } from "solid-js"

import type { FrontendQuestionBlock } from "../../../client/questions/question-answer.js"
import type { QuestionImageQuery, QuestionImageResult } from "../../../../../src/protocol/session/question-protocol-types.js"
import { createQuestionInteractions } from "../../../client/session/workspace/question-interactions.js"
import { QuestionPanel } from "./question-panel.js"
import { createElement, insert, nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { actionOwner } from "../../tests/action-owner-fixture.js"
import { fakeClient, fakeClientActions } from "../../client-context-fixture.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { installFrameHost } from "../../../test-support/undo-history-fixture.js"

/** The label of the row that takes the person's own words, when the agent named none. */
const OWN = "Your own answer"

type MemoryNode = ReturnType<typeof createElement>

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve()
}

/** Mounts the real question panel over one question block, with a client that
 *  records each answer and each cancel it sends and answers each image read
 *  with `questionImage`. */
export function mountQuestionPanel(questions: FrontendQuestionBlock["questions"], questionImage?: (query: QuestionImageQuery) => Promise<QuestionImageResult>) {
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    const frames = installFrameHost()
    const [block, setBlock] = createSignal<FrontendQuestionBlock>({ kind: "question", toolUseId: "question", timestamp: 1, questions })
    const answers: unknown[] = []
    const cancels: string[] = []
    const connection = fakeRuntimeConnection(questionImage === undefined ? {} : { queries: { questionImage } })
    const client = fakeClient({ connection, actions: fakeClientActions({ ...actionOwner(), answer(_toolUseId, sent) { answers.push(sent) }, cancelQuestion(toolUseId) { cancels.push(toolUseId) } }) })
    Reflect.set(globalThis, "__flywheelQuestionPanelTestClient", client)
    // The image viewer watches its viewport's size; the memory host has none to report.
    const resizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver")
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: class { observe() {} disconnect() {} } })
    insert(root, createComponent(QuestionPanel, { block, interactions: createQuestionInteractions(), sessionId: () => "chat" }))
    const row = (label: string) => {
      const found = nodes(root).find((node) => node.properties.class === "question-choice-row" && nodes(node).some((part) => part.properties.class === "question-choice-title" && textContent(part) === label))
      if (!found) throw new Error(`No ${label} choice`)
      return found
    }
    const own = () => {
      const found = nodes(root).find((node) => node.properties.class === "question-own-entry")
      if (!found) throw new Error("No own answer row")
      return found
    }
    const field = (label: string) => {
      const found = nodes(root).find((node) => typeof node.properties["aria-label"] === "string" && node.properties["aria-label"].startsWith(`${label}: `))
      if (!found) throw new Error(`No ${label} field`)
      return found
    }
    const press = (node: MemoryNode) => {
      const handler = node.properties.onClick
      if (node.properties.disabled === true) return
      if (typeof handler !== "function") throw new TypeError("The control has no click handler")
      handler()
    }
    return {
      dispose() {
        disposeRoot()
        frames.restore()
        Reflect.deleteProperty(globalThis, "__flywheelQuestionPanelTestClient")
        if (resizeObserver) Object.defineProperty(globalThis, "ResizeObserver", resizeObserver)
        else Reflect.deleteProperty(globalThis, "ResizeObserver")
      },
      answers,
      cancels,
      undoCleared: frames.cleared,
      /** The open image viewer: its label and the image it shows, with its dialog. */
      viewer() {
        const dialog = nodes(root).find((node) => node.tag === "dialog" && node.properties.modal === true)
        if (!dialog) return undefined
        const image = nodes(dialog).find((node) => node.tag === "img")
        return { dialog, label: dialog.properties["aria-label"], src: image?.properties.src }
      },
      /** The panel itself, which takes the keys of everything inside it. */
      panel() {
        const found = nodes(root).find((node) => typeof node.properties.class === "string" && node.properties.class.includes("question-panel"))
        if (!found) throw new Error("No question panel")
        return found
      },
      /** The image box of the question or choice `label` names. */
      preview(label: string) {
        const found = nodes(root).find((node) => node.properties.class === "question-image" && String(node.properties["aria-label"]).endsWith(`: ${label}`))
        if (!found) throw new Error(`No image of ${label}`)
        return found
      },
      press,
      settle,
      /** Sends the pending question again, as an unrelated update of the client does. */
      publish: (next: FrontendQuestionBlock["questions"]) => setBlock((current) => ({ ...current, questions: next })),
      pick: (label: string) => press(row(label)),
      settleWith(label: "Answer" | "Skip") {
        const control = nodes(root).find((node) => node.tag === "button" && (textContent(node) === label || node.properties["aria-label"] === label))
        if (!control) throw new Error(`No ${label} control`)
        press(control)
      },
      text: () => textContent(root),
      rowText: (node: MemoryNode) => textContent(node),
      row,
      /** The titles of the shaded choices. */
      shaded: () => nodes(root).filter((node) => node.properties["data-shaded"] === true).flatMap((choice) => nodes(choice).filter((node) => node.properties.class === "question-choice-title").map(textContent)),
      checked: (label: string) => row(label).properties["aria-checked"] === true,
      /** The first question's row for the person's own answer. */
      own,
      /** The mark a row draws, and whether it shows a check. */
      mark(label: string) {
        const node = nodes(label === OWN ? own() : row(label)).find((candidate) => candidate.properties.class === "question-mark")
        if (!node) throw new Error(`No ${label} mark`)
        return { node, checked: nodes(node).some((candidate) => candidate.tag === "svg") }
      },
      field,
      type(label: string, value: string) {
        const target = field(label)
        const handler = target.properties.onInput
        if (typeof handler !== "function") throw new TypeError(`The ${label} field takes no input`)
        handler({ currentTarget: Object.assign(target, { value }) })
      },
      minimize() {
        const control = nodes(root).find((node) => node.properties["aria-label"] === "Minimize question")
        if (!control) throw new Error("No minimize control")
        press(control)
      },
      collapsedStrip: () => {
        const strip = nodes(root).find((node) => node.properties.class === "question-collapsed")
        return strip ? textContent(strip) : undefined
      },
    }
  })
}
