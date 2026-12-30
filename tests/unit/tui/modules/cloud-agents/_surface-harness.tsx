/** @jsxImportSource @opentui/solid */
import { setSystemTime } from "bun:test"
import { type CloudAgentsAccountPlan, type CloudAgentsProjectFiles, type CloudAgentsView, cloudAgentsDomain } from "../../../../../src/protocol/modules/cloud-agents.js"
import { moduleDomainReader } from "../../../../../src/protocol/client/modules/module-domain.js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { ToastInput } from "../../../../../src/tui/context/toast.js"
import { CLOUD_AGENTS_NOW, planAnswer, profilesAnswer, projectFilesAnswer, removalAnswer } from "../../../../fixtures/cloud-agents.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { lateAnswers } from "../../../../helpers/late-answers.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
const [{ testRender }, { createSignal }, { createComponent }, { ThemeProvider }, { createCloudAgentsSurface }, { createModalStack }] = await Promise.all([
  import("../../../../helpers/tui-render.js"), import("solid-js"), import("solid-js/web"), import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modules/cloud-agents/surface.js"), import("../../../../../src/tui/components/modal-stack.js"),
])

interface Answers {
  readonly plan?: CloudAgentsAccountPlan
  readonly files?: CloudAgentsProjectFiles
  readonly refusal?: string
  readonly regions?: readonly string[]
  /** The runtime answers no act, as after a lost connection. */
  readonly silent?: true
}

/** Opens the real surface over scripted answers, with the module's view published through `publish`. */
export async function open(initial: CloudAgentsView, answers: Answers = {}, size = { width: 80, height: 60 }, argument?: string) {
  setSystemTime(CLOUD_AGENTS_NOW)
  const commands: FrontendMutation[] = []
  const copied: string[] = []
  const toasts: ToastInput[] = []
  const lanes = fakeLanes()
  const late = lateAnswers()
  const modal = createModalStack()
  const [view, setView] = createSignal(initial)
  const done = async () => answers.silent ? await new Promise<never>(() => {}) : answers.refusal === undefined ? { ok: true as const } : { ok: false as const, error: answers.refusal }
  function Surface() {
    createCloudAgentsSurface({
      modal, enabled: () => true, runtimeOpensBrowser: true, onLane: lanes.onLane,
      read: moduleDomainReader((domain) => domain.domain === cloudAgentsDomain.domain ? view() : undefined),
      clipboard: { copy: async (text) => { copied.push(text); return "clipboard" } },
      showToast: (toast) => { toasts.push(toast) },
      client: {
        query: runtimeQuery({ "cloud_agents.build_log": () => late.reply("cloud_agents.build_log", () => ({ log: "E: Unable to locate package libfoo" })) }),
        dispatch: recordedDispatch((command) => commands.push(command), runtimeDispatch({
          "cloud_agents.watch": async () => ({ ok: true }),
          "cloud_agents.profiles": async () => answers.regions === undefined ? profilesAnswer : { ...profilesAnswer, regions: answers.regions },
          "cloud_agents.account_plan": () => late.reply("cloud_agents.account_plan", () => answers.plan ?? planAnswer),
          "cloud_agents.project_files": () => late.reply("cloud_agents.project_files", () => answers.files ?? projectFilesAnswer),
          "cloud_agents.removal_plan": () => late.reply("cloud_agents.removal_plan", () => removalAnswer),
          "cloud_agents.automatic": done, "cloud_agents.open_project": done,
          "cloud_agents.sign_in": done, "cloud_agents.set_up": done, "cloud_agents.start_setup": done, "cloud_agents.place": done,
          "cloud_agents.allow_file": done, "cloud_agents.build": done, "cloud_agents.remove": done,
        })),
      },
    })(argument)
    const entry = modal.stack[0]
    if (!entry) throw new Error("Cloud agents did not open")
    return typeof entry.element === "function" ? entry.element() : entry.element
  }
  const rendered = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() { return createComponent(Surface, {}) } }), size)
  const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve(); await rendered.renderOnce(); await rendered.renderOnce() }
  await settle()
  const spans = () => rendered.captureSpans().lines.flatMap((line) => line.spans)
  return {
    commands, copied, toasts, modal, lanes, late, settle,
    /** The renderable of the control `id`. */
    control: (id: string) => rendered.renderer.root.findDescendantById(`cloud-agents-${id}`), spans, rendered,
    /** Without the frame, so a check reads wrapped sentences whole. */
    text: () => rendered.captureCharFrame().split("\n").map((line) => line.replace(/[│╭╮╰╯─]/g, "").trim()).filter(Boolean).join(" ").replace(/ +/g, " "),
    lines: () => rendered.captureCharFrame().split("\n"),
    sent: () => commands.filter(({ type }) => !["cloud_agents.watch", "cloud_agents.profiles", "cloud_agents.account_plan", "cloud_agents.project_files", "cloud_agents.removal_plan"].includes(type)),
    async press(...names: readonly string[]) { for (const name of names) { modal.stack[0]?.onKey?.({ name }); await settle() } },
    /** Moves the cursor to the control whose line starts with `label`, as a person does. */
    async goTo(label: string) {
      for (let step = 0; step < 20; step++) {
        if (rendered.captureCharFrame().includes(`> ${label}`)) return
        modal.stack[0]?.onKey?.({ name: "down" })
        await settle()
      }
      throw new Error(`No control "${label}" in\n${rendered.captureCharFrame()}`)
    },
    async publish(next: CloudAgentsView) { setView(next); await settle() },
    [Symbol.dispose]() { rendered.renderer.destroy(); setSystemTime() },
  }
}
