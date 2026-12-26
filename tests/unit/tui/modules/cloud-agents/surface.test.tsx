/** @jsxImportSource @opentui/solid */
import { expect, setSystemTime, test } from "bun:test"
import { type CloudAgentsAccountPlan, type CloudAgentsProjectFiles, type CloudAgentsView, cloudAgentsDomain } from "../../../../../src/protocol/modules/cloud-agents.js"
import { moduleDomainReader } from "../../../../../src/protocol/client/modules/module-domain.js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import type { ToastInput } from "../../../../../src/tui/context/toast.js"
import { accountReadyView, allowingView, CLOUD_AGENTS_ACCOUNT, CLOUD_AGENTS_NOW, failedBuildView, machinesView, newProjectView, planAnswer, profilesAnswer, projectFilesAnswer, removalAnswer, runningView } from "../../../../fixtures/cloud-agents.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
const [{ testRender }, { createSignal }, { createComponent }, { ThemeProvider }, { createCloudAgentsSurface }, { createModalStack }] = await Promise.all([
  import("../../../../helpers/tui-render.js"), import("solid-js"), import("solid-js/web"), import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modules/cloud-agents/surface.js"), import("../../../../../src/tui/components/modal-stack.js"),
])
const theme = resolveTheme(flywheelTheme, "dark")

interface Answers {
  readonly plan?: CloudAgentsAccountPlan
  readonly files?: CloudAgentsProjectFiles
  readonly refusal?: string
  /** The runtime answers no act, as after a lost connection. */
  readonly silent?: true
}

async function open(initial: CloudAgentsView, answers: Answers = {}, size = { width: 80, height: 60 }) {
  setSystemTime(CLOUD_AGENTS_NOW)
  const commands: FrontendMutation[] = []
  const copied: string[] = []
  const toasts: ToastInput[] = []
  const typed: string[] = []
  const lanes = fakeLanes()
  const modal = createModalStack()
  const [view, setView] = createSignal(initial)
  const done = async () => answers.silent ? await new Promise<never>(() => {}) : answers.refusal === undefined ? { ok: true as const } : { ok: false as const, error: answers.refusal }
  function Surface() {
    createCloudAgentsSurface({
      modal, enabled: () => true, runtimeOpensBrowser: true, onLane: lanes.onLane,
      read: moduleDomainReader((domain) => domain.domain === cloudAgentsDomain.domain ? view() : undefined),
      clipboard: { copy: async (text) => { copied.push(text); return "clipboard" } },
      showToast: (toast) => { toasts.push(toast) }, runCommand: (text) => { typed.push(text) },
      client: {
        query: runtimeQuery({ "cloud_agents.build_log": async () => ({ log: "E: Unable to locate package libfoo" }) }),
        dispatch: recordedDispatch((command) => commands.push(command), runtimeDispatch({
          "cloud_agents.watch": async () => ({ ok: true }),
          "cloud_agents.profiles": async () => profilesAnswer,
          "cloud_agents.account_plan": async () => answers.plan ?? planAnswer,
          "cloud_agents.project_files": async () => answers.files ?? projectFilesAnswer,
          "cloud_agents.removal_plan": async () => removalAnswer,
          "cloud_agents.sign_in": done, "cloud_agents.set_up": done, "cloud_agents.place": done,
          "cloud_agents.allow_file": done, "cloud_agents.build": done, "cloud_agents.remove": done,
        })),
      },
    })()
    const entry = modal.stack[0]
    if (!entry) throw new Error("Cloud agents did not open")
    return typeof entry.element === "function" ? entry.element() : entry.element
  }
  const rendered = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() { return createComponent(Surface, {}) } }), size)
  const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve(); await rendered.renderOnce(); await rendered.renderOnce() }
  await settle()
  const spans = () => rendered.captureSpans().lines.flatMap((line) => line.spans)
  return {
    commands, copied, toasts, typed, modal, lanes, settle, spans,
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

test("a project without a setup goes from one sentence to one confirmed account", async () => {
  using surface = await open(newProjectView)
  expect(surface.text()).toContain("Agents work on small machines in your own AWS account, so many can run at once without slowing this computer.")
  expect(surface.text()).toContain("about $0.08 an hour at AWS list prices")
  await surface.press("return")
  expect(surface.text()).toContain(`AWS account ${CLOUD_AGENTS_ACCOUNT}`)
  expect(surface.text()).toContain("Bucket for the project files, which it keeps for one day new")
  expect(surface.text()).toContain("This computer must stay on and connected while agents work.")
  // The person chooses another profile from the list of the AWS CLI.
  await surface.press("return", "down", "return")
  expect(surface.commands.at(-1)).toEqual({ type: "cloud_agents.account_plan", profile: "sandbox" })
  expect(surface.sent()).toEqual([])
  await surface.goTo("Set up account")
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.set_up", profile: "sandbox", region: "us-west-2", confirmedAccount: CLOUD_AGENTS_ACCOUNT }])
  await surface.publish({ ...newProjectView, work: { kind: "setup", startedAt: CLOUD_AGENTS_NOW - 5_000 } })
  expect(surface.text()).toContain("Setting up the AWS account 05s You can close this. The work goes on.")
  await surface.publish({ ...accountReadyView, ended: { kind: "setup", at: CLOUD_AGENTS_NOW } })
  expect(surface.text()).toContain("What goes to your AWS account")
})

test("a setup that failed while the surface was closed says so on the first page", async () => {
  using surface = await open({ ...newProjectView, ended: { kind: "setup", at: CLOUD_AGENTS_NOW, problem: { message: "The profile now reaches another account.", advice: "Check the account number, then confirm again." } } })
  expect(surface.spans().find(({ text }) => text.includes("now reaches another account"))?.fg.equals(theme.error)).toBe(true)
  expect(surface.text()).toContain("Check the account number, then confirm again.")
  await surface.goTo("Set up")
})

test("a missing right shows the whole policy in the error color and copies it", async () => {
  const policy = '{\n  "Action": "iam:CreateRole"\n}'
  using surface = await open(newProjectView, { plan: { kind: "problem", problem: { message: "The profile default may not create roles.", advice: "Give this policy to your AWS administrator.", policy } } })
  await surface.press("return")
  expect(surface.spans().find(({ text }) => text.includes("may not create roles"))?.fg.equals(theme.error)).toBe(true)
  expect(surface.text()).toContain('"Action": "iam:CreateRole"')
  await surface.goTo("Copy the policy")
  await surface.press("return")
  expect(surface.copied).toEqual([policy])
  expect(surface.toasts).toEqual([{ message: "Policy copied to clipboard", variant: "info" }])
})

test("an expired sign-in offers the exact command and runs it for the person", async () => {
  using surface = await open(newProjectView, { plan: { kind: "problem", problem: { message: "The AWS sign-in of default expired.", command: "aws sso login --profile default", signIn: "default" } } })
  await surface.press("return")
  expect(surface.text()).toContain("aws sso login --profile default")
  await surface.goTo("Sign in")
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.sign_in", profile: "default" }])
})

test("environment files stay here until the person allows each one, and a build names the account", async () => {
  using surface = await open(accountReadyView)
  expect(surface.text()).toContain(".env off Stays on this computer")
  await surface.goTo(".env")
  await surface.press("return")
  await surface.publish(allowingView(accountReadyView, ".env"))
  expect(surface.text()).toContain(".env on Goes to your AWS account with the image")
  expect(surface.text()).toContain("api/.env.local off")
  // Another client takes the first file back. This one then changes only the second.
  await surface.publish(accountReadyView)
  expect(surface.text()).toContain(".env off Stays on this computer")
  await surface.goTo("api/.env.local")
  await surface.press("return")
  await surface.goTo("Build the image")
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.allow_file", path: ".env", allowed: true }, { type: "cloud_agents.allow_file", path: "api/.env.local", allowed: true }, { type: "cloud_agents.build", confirmedAccount: CLOUD_AGENTS_ACCOUNT }])
})

test("a failed build shows its log on demand and hands the script to an agent in the chat", async () => {
  using surface = await open(failedBuildView)
  expect(surface.text()).toContain("The setup script failed: apt-get could not find libfoo.")
  expect(surface.text()).not.toContain("Unable to locate package")
  expect(surface.text().indexOf("Let an agent correct it")).toBeLessThan(surface.text().indexOf("What goes to your AWS account"))
  await surface.goTo("Show the log")
  await surface.press("return")
  expect(surface.text()).toContain("E: Unable to locate package libfoo")
  await surface.goTo("Let an agent correct it")
  await surface.press("return")
  expect(surface.typed).toEqual(["/cloud-agents setup"])
  expect(surface.modal.stack).toHaveLength(0)
})

test("the set-up view shows each machine with its time and estimate, and saves the switch as it changes", async () => {
  using surface = await open(runningView)
  const text = surface.text()
  expect(text).toContain("2 machines")
  expect(text).toContain("Write the parser 30m 00s · ~$0.04 running: bun run test")
  expect(text).toContain("Review the design 10m 00s · ~$0.01 paused")
  expect(text).toContain("Today ~$0.50 Estimate for all projects on this computer")
  expect(surface.spans().find((span) => span.text === "on")?.fg.equals(theme.success)).toBe(true)
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.place", agents: "this-computer" }])
})

test("a removal names what goes and what stayed, and its first control keeps everything", async () => {
  using surface = await open(runningView)
  await surface.goTo("Remove from AWS")
  await surface.press("return")
  expect(surface.text()).toContain("Machine images 2")
  expect(surface.text()).toContain("1 other Flywheel installation uses this account, so the bucket and the build role stay.")
  await surface.goTo("Keep it")
  await surface.press("right", "return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.remove", confirmedAccount: CLOUD_AGENTS_ACCOUNT }])
  await surface.publish({ ...newProjectView, ended: { kind: "removal", at: CLOUD_AGENTS_NOW, remaining: [{ object: "S3 bucket flywheel", reason: "AWS refused s3:DeleteBucket." }] } })
  expect(surface.text()).toContain("This is still in your AWS account: S3 bucket flywheel AWS refused s3:DeleteBucket.")
})

test("a removal of every installation shows what all of them have", async () => {
  using surface = await open(runningView)
  await surface.goTo("Remove from AWS")
  await surface.press("return")
  expect(surface.text()).toContain("Running machines 1")
  await surface.goTo("Also remove what they made")
  await surface.press("return")
  expect(surface.text()).toContain("Machine images 5 Running machines 3")
})

test.each([
  ["setup", newProjectView], ["sign-in", newProjectView], ["removal", runningView],
] as const)("one press of Esc leaves a running %s", async (kind, view) => {
  using surface = await open(view)
  if (kind === "removal") await surface.goTo("Remove from AWS")
  await surface.press("return")
  expect(surface.text()).toContain("esc back")
  await surface.publish({ ...view, work: { kind, startedAt: CLOUD_AGENTS_NOW } })
  expect(surface.text()).toContain("You can close this.")
  expect(surface.text()).not.toContain("Back")
  await surface.press("escape")
  expect(surface.modal.stack).toHaveLength(0)
})

test("Back works while an act waits for its answer, and a second act does not start", async () => {
  using surface = await open(newProjectView, { silent: true })
  await surface.press("return")
  await surface.goTo("Set up account")
  await surface.press("return", "return")
  expect(surface.sent()).toHaveLength(1)
  await surface.press("escape")
  expect(surface.text()).toContain("so many can run at once")
  await surface.press("escape")
  expect(surface.modal.stack).toHaveLength(0)
})

test("the switch says that agents wait for the first image, and a failed sign-in of another page is not repeated", async () => {
  using waiting = await open(accountReadyView)
  expect(waiting.text()).toContain("Subagents and workflow agents that start after the machine image is ready run in your AWS account.")
  using surface = await open({ ...runningView, ended: { kind: "sign-in", at: CLOUD_AGENTS_NOW, problem: { message: "The sign-in did not end in time.", signIn: "sandbox" } } })
  expect(surface.text()).toContain("Subagents and workflow agents that start from now on run in your AWS account.")
  expect(surface.text()).not.toContain("The sign-in did not end in time.")
})

test("a total without a price says that it is not known", async () => {
  using surface = await open({ ...runningView, usdPerMachineHour: null, machines: runningView.machines && { ...runningView.machines, today: null } })
  expect(surface.text()).toContain("Today not known yet AWS has not given its price.")
  expect(surface.text()).not.toContain("$")
})

test("a refused act says why, and the control works again", async () => {
  using surface = await open(runningView, { refusal: "The account changed." })
  await surface.press("return")
  expect(surface.spans().find(({ text }) => text.includes("The account changed."))?.fg.equals(theme.error)).toBe(true)
  await surface.press("return")
  expect(surface.sent()).toHaveLength(2)
})

test("machines that arrive, start, and end move no action", async () => {
  using surface = await open({ ...runningView, machines: null }, {}, { width: 80, height: 34 })
  const lines = () => ["Rebuild the image", "Change the account", "Remove from AWS"].map((label) => surface.lines().findIndex((line) => line.includes(label)))
  const first = lines()
  expect(first).not.toContain(-1)
  const rows = runningView.machines?.rows ?? []
  for (const count of [2, 0, 1, 40]) {
    await surface.publish(machinesView(Array.from({ length: count }, (_, index) => ({ id: `m${index}`, agent: `Agent ${index}`, state: "running", ranMs: 0, ...rows[index] }))))
    expect(surface.text()).toContain(count === 0 ? "No machine runs now." : `${count} machine`)
    expect(lines()).toEqual(first)
  }
})

test("a live update moves no line and keeps the cursor, and the machines are watched only while open", async () => {
  using surface = await open(runningView, {}, { width: 80, height: 34 })
  // Another client can be the one for which the runtime sends the machines, so this one always says that it watches.
  const watches = () => surface.commands.filter(({ type }) => type === "cloud_agents.watch")
  expect(watches()).toEqual([{ type: "cloud_agents.watch", open: true }])
  await surface.goTo("Rebuild the image")
  const before = surface.lines()
  const machines = runningView.machines
  if (machines === null) throw new Error("The view has machines")
  await surface.publish({ ...runningView, machines: { ...machines, rows: machines.rows.map((row) => row.id === "m1" ? { ...row, detail: "bun run lint" } : row) } })
  expect(watches()).toHaveLength(1)
  const after = surface.lines()
  expect(after.findIndex((line) => line.includes("> Rebuild the image"))).toBe(before.findIndex((line) => line.includes("> Rebuild the image")))
  // Another client still watches, so the new connection sees all the machines before it states its own watch.
  surface.lanes.end()
  surface.lanes.open()
  await surface.publish({ ...runningView })
  expect(watches()).toHaveLength(2)
  expect(surface.text()).toContain("> Rebuild the image")
  // With no other watcher, the snapshot can arrive before the new watch takes effect.
  surface.lanes.end()
  surface.lanes.open()
  await surface.publish({ ...runningView, machines: null })
  expect(watches()).toHaveLength(3)
  await surface.press("escape")
  expect(surface.commands.at(-1)).toEqual({ type: "cloud_agents.watch", open: false })
  surface.lanes.open()
  expect(watches()).toHaveLength(4)
})
