import { createComponent, createRoot, createSignal } from "solid-js"
import type { CloudAgentsAccountPlan, CloudAgentsProjectFiles, CloudAgentsView } from "../../../../src/protocol/modules/cloud-agents.js"
import type { FrontendMutation } from "../../../../src/protocol/runtime/app-service-types.js"
import { planAnswer, profilesAnswer, projectFilesAnswer, removalAnswer } from "../../../../tests/fixtures/cloud-agents.js"
import { fakeLanes } from "../../../../tests/helpers/fake-lanes.js"
import { lateAnswers } from "../../../../tests/helpers/late-answers.js"
import type { RemoteHostCapability } from "../../host.js"
import { ClientContext } from "../../app/client-context.js"
import { fakeClient, fakeClientActions, fakeClientHost, fakeViewState } from "../../app/client-context-fixture.js"
import { createElement, insert, nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { CloudAgentsSheet } from "./sheet.js"

/** Runs the real sheet over scripted answers, with the module's view published through `publish`. */
export function mountCloudAgents(initial: CloudAgentsView, options: { readonly plan?: CloudAgentsAccountPlan; readonly files?: CloudAgentsProjectFiles; readonly refusal?: string; readonly relay?: true; readonly argument?: string } = {}) {
  const late = lateAnswers()
  return createRoot((dispose) => {
    const root = createElement("root")
    const lanes = fakeLanes()
    const mutations: FrontendMutation[] = []
    const invoked: string[] = []
    let closed = 0
    const [view, setView] = createSignal(initial)
    const idle = fakeViewState()
    const client = fakeClient({
      state: () => ({ ...idle, modules: { ...idle.modules, cloud_agents: view() } }),
      host: fakeClientHost({ capabilities: options.relay ? { remote: relayCapability } : {} }),
      actions: fakeClientActions({ invokeCommand: (name, args) => { invoked.push(`/${name} ${args}`) } }),
      closeSheet: () => { closed++ },
      connection: fakeRuntimeConnection({
        onDispatch: (mutation) => { mutations.push(mutation) },
        queries: { "cloud_agents.build_log": () => ({ log: "E: Unable to locate package libfoo" }) },
        mutations: {
          "cloud_agents.watch": () => ({ ok: true }), "cloud_agents.profiles": () => profilesAnswer, "cloud_agents.account_plan": () => late.reply("cloud_agents.account_plan", () => options.plan ?? planAnswer),
          "cloud_agents.project_files": () => late.reply("cloud_agents.project_files", () => options.files ?? projectFilesAnswer), "cloud_agents.removal_plan": () => late.reply("cloud_agents.removal_plan", () => removalAnswer),
          "cloud_agents.automatic": () => ({ ok: true }), "cloud_agents.open_project": () => ({ ok: true }),
          "cloud_agents.sign_in": () => ({ ok: true }), "cloud_agents.set_up": () => ({ ok: true }), "cloud_agents.start_setup": () => ({ ok: true }), "cloud_agents.place": () => ({ ok: true }),
          "cloud_agents.allow_file": () => options.refusal === undefined ? { ok: true } : { ok: false, error: options.refusal }, "cloud_agents.build": () => ({ ok: true }), "cloud_agents.remove": () => ({ ok: true }),
        },
      }, lanes.client),
    })
    insert(root, createComponent(ClientContext.Provider, { value: client, get children() { return createComponent(CloudAgentsSheet, options.argument === undefined ? {} : { argument: options.argument }) } }))
    const named = (label: string) => nodes(root).find((item) => item.tag === "button" && (textContent(item) === label || String(item.properties["aria-label"]).startsWith(label)))
    return {
      mutations, invoked, named, lanes, late,
      closed: () => closed,
      sent: () => mutations.filter(({ type }) => !["cloud_agents.watch", "cloud_agents.profiles", "cloud_agents.account_plan", "cloud_agents.project_files", "cloud_agents.removal_plan"].includes(type)),
      row: (label: string) => nodes(root).find((item) => String(item.properties.class).split(" ").includes("sheet-row") && textContent(item).startsWith(label)),
      paragraph: (start: string) => nodes(root).find((item) => item.tag === "p" && textContent(item).startsWith(start)),
      text: () => textContent(root),
      /** The text of the part of the sheet with the class `name`, or nothing while the part is absent. */
      part: (name: string) => nodes(root).filter((item) => String(item.properties.class).split(" ").includes(name)).map(textContent).join(""),
      /** The part of the sheet with the class `name`. */
      element: (name: string) => nodes(root).find((item) => String(item.properties.class).split(" ").includes(name)),
      publish: setView,
      async click(label: string) {
        const run = named(label)?.properties.onClick
        if (typeof run !== "function") throw new TypeError(`Missing click: ${label}`)
        run()
        await settle()
      },
      settle, dispose,
    }
  })
}

const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }

/** The sheet reads only that its host has this capability. */
const relayCapability: RemoteHostCapability = {
  deviceId: "phone",
  snapshot: () => ({ deviceLabel: "phone", runtimes: [], selected: undefined, pairing: { status: "idle" } }),
  onChange: () => () => {}, pair: async () => {}, setLabel: async () => {}, select: () => {}, forget: async () => {},
  createProject: async () => { throw new Error("The sheet creates no project") },
}
