/** @jsxImportSource @opentui/solid */
import { expect, setSystemTime, test } from "bun:test"
import { type CloudAgentsAccountPlan, type CloudAgentsProjectFiles, type CloudAgentsView, cloudAgentsDomain } from "../../../../../src/protocol/modules/cloud-agents.js"
import { moduleDomainReader } from "../../../../../src/protocol/client/modules/module-domain.js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import type { ToastInput } from "../../../../../src/tui/context/toast.js"
import { accountReadyView, allowingView, CLOUD_AGENTS_ACCOUNT, CLOUD_AGENTS_NOW, failedBuildView, machinesView, newProjectView, planAnswer, profilesAnswer, projectFilesAnswer, removalAnswer, runningView, setupView } from "../../../../fixtures/cloud-agents.js"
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
  readonly regions?: readonly string[]
  /** The runtime answers no act, as after a lost connection. */
  readonly silent?: true
}

async function open(initial: CloudAgentsView, answers: Answers = {}, size = { width: 80, height: 60 }, argument?: string) {
  setSystemTime(CLOUD_AGENTS_NOW)
  const commands: FrontendMutation[] = []
  const copied: string[] = []
  const toasts: ToastInput[] = []
  const lanes = fakeLanes()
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
        query: runtimeQuery({ "cloud_agents.build_log": async () => ({ log: "E: Unable to locate package libfoo" }) }),
        dispatch: recordedDispatch((command) => commands.push(command), runtimeDispatch({
          "cloud_agents.watch": async () => ({ ok: true }),
          "cloud_agents.profiles": async () => answers.regions === undefined ? profilesAnswer : { ...profilesAnswer, regions: answers.regions },
          "cloud_agents.account_plan": async () => answers.plan ?? planAnswer,
          "cloud_agents.project_files": async () => answers.files ?? projectFilesAnswer,
          "cloud_agents.removal_plan": async () => removalAnswer,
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
    commands, copied, toasts, modal, lanes, settle, spans, rendered,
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

test("one confirmation names the account, the price, the files, and the model, and starts the whole setup", async () => {
  using surface = await open(newProjectView)
  expect(surface.text()).toContain("Run agents on machines in your own AWS account, so many can work at once without slowing this computer.")
  expect(surface.text()).toContain("from $0.08 an hour while it runs")
  await surface.press("return")
  expect(surface.text()).toContain(`AWS account ${CLOUD_AGENTS_ACCOUNT}`)
  // The resources show as a count. Their names open below it.
  expect(surface.text()).toContain("New AWS resources 1 ▸")
  expect(surface.text()).not.toContain("S3 bucket flywheel")
  await surface.goTo("New AWS resources")
  await surface.press("return")
  expect(surface.text()).toContain("New AWS resources 1 ▾ S3 bucket flywheel-111122223333 Bucket for the project files, which it keeps for one day")
  expect(surface.text()).not.toContain("IAM role flywheel-build")
  await surface.press("return")
  expect(surface.text()).not.toContain("S3 bucket flywheel")
  await surface.goTo("AWS profile")
  // The person chooses another profile from the list of the AWS CLI.
  await surface.press("return", "down", "return")
  expect(surface.commands.at(-1)).toEqual({ type: "cloud_agents.account_plan", profile: "sandbox" })
  const shown = surface.text()
  expect(shown).toContain("Machine price from $0.08 an hour while it runs")
  expect(shown).toContain("Project files to upload 1,234 files, 12.0 MiB")
  expect(shown).toContain("Upload .env Off Upload api/.env.local Off")
  // Both files go on, and one goes off again. Nothing leaves this computer before the confirmation.
  await surface.goTo("Upload .env")
  await surface.press("return")
  await surface.goTo("Upload api/.env.local")
  await surface.press("return")
  await surface.press("up", "return")
  expect(surface.text()).toContain("Upload .env Off Upload api/.env.local On")
  expect(surface.sent()).toEqual([])
  await surface.goTo("Set up cloud agents")
  // One screen names everything that the person agrees to.
  for (const consent of [
    "Projects [Each project you open] / This project", "What happens for each project you open",
    "The project files and Git history go to this AWS account.", "A .env file goes only if you turn it on.",
    "gpt-6 reads the project, except .env files, and writes or corrects the setup script", "It uses your plan or API key.",
    "Each machine gets the credentials that the project's tools need, now and later.", "Machines need this computer.",
    "AWS charges for the machines and for up to 4 image builds.",
  ]) expect(surface.text()).toContain(consent)
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.start_setup", confirmedAccount: CLOUD_AGENTS_ACCOUNT, profile: "sandbox", region: "us-west-2", environmentFiles: ["api/.env.local"], automatic: true }])
  await surface.publish({ ...newProjectView, work: { kind: "setup", startedAt: CLOUD_AGENTS_NOW - 5_000 } })
  expect(surface.text()).toContain("Setting up the AWS account 05s You can close this window.")
  await surface.publish({ ...setupView({ state: "preparing", builds: 0 }), ended: { kind: "setup", at: CLOUD_AGENTS_NOW } })
  expect(surface.text()).toContain("Machine image checking tools, 1m 05s")
  expect(surface.text()).not.toContain("Project files to upload")
})

test("Project scope limits the confirmation to this project", async () => {
  using surface = await open(newProjectView, {}, undefined, "setup")
  await surface.goTo("Projects")
  await surface.press("return")
  expect(surface.text()).toContain("Projects Each project you open / [This project]")
  expect(surface.sent()).toEqual([])
  await surface.goTo("Set up cloud agents")
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.start_setup", confirmedAccount: CLOUD_AGENTS_ACCOUNT, profile: "default", region: "us-west-2", environmentFiles: [] }])
})

test("a file chosen for one account is not chosen for another", async () => {
  using surface = await open(newProjectView)
  await surface.press("return")
  await surface.goTo("Upload .env")
  await surface.press("return")
  await surface.goTo("AWS profile")
  await surface.press("return", "down", "return")
  await surface.goTo("Set up cloud agents")
  await surface.press("return")
  expect(surface.sent()).toEqual([expect.objectContaining({ profile: "sandbox", region: "us-west-2", environmentFiles: [] })])
})

test("the confirmation says when a model first writes the script, and is not there for a project that cannot have an image", async () => {
  using scriptless = await open(newProjectView, { files: { kind: "files", files: 3, bytes: 10, setupScript: false, environmentFiles: [], model: "gpt-6" } })
  await scriptless.press("return")
  expect(scriptless.text()).toContain("Setup script .agents/setup, not written yet")
  using refused = await open(newProjectView, { files: { kind: "problem", problem: { message: "This project is not a Git repository." } } })
  await refused.press("return")
  expect(refused.text()).toContain("This project is not a Git repository.")
  expect(refused.text()).not.toContain("Set up cloud agents")
})

test("a repair of the account of a project whose image serves asks about no file and can start no build", async () => {
  using surface = await open(allowingView(runningView, ".env"))
  await surface.goTo("Change account")
  await surface.press("return")
  expect(surface.text()).not.toContain("Project files to upload")
  expect(surface.text()).not.toContain("Each project you open")
  await surface.goTo("Set up cloud agents")
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.set_up", confirmedAccount: CLOUD_AGENTS_ACCOUNT, profile: "sandbox", region: "us-west-2" }])
})

test.each([
  ["preparing", setupView({ state: "preparing", builds: 0 }), "checking tools, 1m 05s Agents run on this computer until it is ready. You can close this window."],
  ["uploading", setupView({ state: "building", builds: 1 }, { state: "uploading", startedAt: CLOUD_AGENTS_NOW }), "uploading, 1m 05s Agents run on this computer until it is ready."],
  ["building", setupView({ state: "building", builds: 2 }, { state: "building", startedAt: CLOUD_AGENTS_NOW }), "building, 1m 05s Build 2 of at most 4."],
  ["repairing", setupView({ state: "repairing", builds: 1 }, failedBuildView.image), "correcting the setup script, 1m 05s Agents run on this computer until it is ready."],
] as const)("a surface that opens again shows the setup that is %s, and no failure or second start", async (_state, view, says) => {
  using surface = await open(view)
  expect(surface.text()).toContain(`Machine image ${says}`)
  for (const absent of ["could not find libfoo", "Try again", "Build image", "Change account", "Project files to upload"]) expect(surface.text()).not.toContain(absent)
  await surface.press("escape")
  expect(surface.modal.stack).toHaveLength(0)
  expect(surface.sent()).toEqual([])
})

test("a retry beside an image that serves first shows what goes to AWS", async () => {
  using surface = await open(allowingView({ ...runningView, image: { ...failedBuildView.image, state: "failed", builtAt: 1 } }, ".env"))
  await surface.goTo("Try again")
  await surface.press("return")
  expect(surface.sent()).toEqual([])
  for (const shown of ["Cloud agents › Rebuild image", "Upload .env On", "gpt-6 reads the project", "AWS charges for up to 4 image builds."]) expect(surface.text()).toContain(shown)
  await surface.goTo("Rebuild image")
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.start_setup", confirmedAccount: CLOUD_AGENTS_ACCOUNT, region: "us-west-2", environmentFiles: [".env"] }])
})

test("the setup argument opens the confirmation of a new project or the setup of one that has an account, and starts nothing", async () => {
  using fresh = await open(newProjectView, {}, undefined, "setup")
  await fresh.goTo("Set up cloud agents")
  using running = await open(setupView({ state: "preparing", builds: 0 }), {}, undefined, "setup")
  expect(running.text()).toContain("checking tools")
  expect([...fresh.sent(), ...running.sent()]).toEqual([])
})

test("a running setup offers no repair of the account", async () => {
  using surface = await open({ ...setupView({ state: "building", builds: 1 }), identityProblem: { message: "AWS refuses this computer's identity." } })
  expect(surface.text()).toContain("AWS refuses this computer's identity.")
  expect(surface.text()).not.toContain("Repair setup")
})

test("a client that still asks for the confirmation shows the setup that another client started, and how it ends", async () => {
  using surface = await open(accountReadyView)
  await surface.goTo("Change account")
  await surface.press("return")
  await surface.goTo("Set up cloud agents")
  await surface.publish(setupView({ state: "preparing", builds: 0 }))
  expect(surface.text()).toContain("checking tools")
  expect(surface.text()).not.toContain("Set up cloud agents")
  await surface.publish(setupView({ state: "failed", builds: 1, problem: { message: "The project needs a private registry." }, hasLog: true }, failedBuildView.image))
  for (const shown of ["The project needs a private registry.", "Show log", "Try again"]) expect(surface.text()).toContain(shown)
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
  expect(surface.text()).toContain("Machine image not built Agents run on this computer until it is ready.")
  await surface.goTo("Build image")
  await surface.press("return")
  expect(surface.text()).toContain("Upload .env Off")
  await surface.goTo("Upload .env")
  await surface.press("return")
  await surface.publish(allowingView(accountReadyView, ".env"))
  expect(surface.text()).toContain("Upload .env On Upload api/.env.local Off")
  // Another client takes the first file back. This one then changes only the second.
  await surface.publish(accountReadyView)
  expect(surface.text()).toContain("Upload .env Off")
  await surface.goTo("Upload api/.env.local")
  await surface.press("return")
  await surface.goTo("Build image")
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.allow_file", path: ".env", allowed: true }, { type: "cloud_agents.allow_file", path: "api/.env.local", allowed: true }, { type: "cloud_agents.start_setup", confirmedAccount: CLOUD_AGENTS_ACCOUNT, region: "us-west-2", environmentFiles: [] }])
})

test.each([
  ["build", failedBuildView],
  ["setup", setupView({ state: "failed", builds: 4, problem: { message: "The setup script failed: apt-get could not find libfoo.", advice: "Correct .agents/setup by hand." }, hasLog: true }, failedBuildView.image)],
])("a failed %s shows its cause once, its log on demand, and one retry that asks again", async (_kind, view) => {
  using surface = await open(view)
  expect(surface.text()).toContain("Machine image failed Agents run on this computer until it is ready.")
  expect(surface.text().split("could not find libfoo")).toHaveLength(2)
  expect(surface.text()).toContain("The setup script failed: apt-get could not find libfoo.")
  expect(surface.text()).not.toContain("Unable to locate package")
  await surface.goTo("Show log")
  await surface.press("return")
  expect(surface.text()).toContain("E: Unable to locate package libfoo")
  await surface.goTo("Try again")
  await surface.press("return")
  // The retry asks for everything that the first confirmation did.
  expect(surface.sent()).toEqual([])
  for (const shown of [`AWS account ${CLOUD_AGENTS_ACCOUNT}, us-west-2`, "credentials that the project's tools need", "up to 4 image builds"]) expect(surface.text()).toContain(shown)
  await surface.goTo("Build image")
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.start_setup", confirmedAccount: CLOUD_AGENTS_ACCOUNT, region: "us-west-2", environmentFiles: [] }])
  expect(surface.modal.stack).toHaveLength(1)
})

test("the set-up view shows each machine with its time and estimate, and saves the switch as it changes", async () => {
  using surface = await open(runningView)
  const text = surface.text()
  expect(text).toContain("2 machines")
  expect(text).toContain("Cost today, all projects ~$0.50")
  expect(text).toContain("Write the parser 30m 00s · ~$0.04 bun run test. Ran out of memory (7.8 of 8 GB)")
  expect(text).toContain("Review the design 10m 00s · ~$0.01 Paused")
  expect(surface.spans().find((span) => span.text === "On")?.fg.equals(theme.success)).toBe(true)
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.place", agents: "this-computer" }])
})

test("a machine names its memory only when that was short", async () => {
  const machine = (id: string, agent: string, peak: number) => ({ id, agent, state: "running" as const, ranMs: 60_000, memory: { peakBytes: peak * 2 ** 30, totalBytes: 8 * 2 ** 30, kills: 0 } })
  using surface = await open(machinesView([machine("a", "Roomy", 6), machine("b", "Tight", 7.5)]))
  expect(surface.text()).toContain("Roomy 1m 00s · under $0.01 Tight 1m 00s · under $0.01 Used 7.5 of 8 GB memory")
})

test("Machine access shows neutral agent notes and read-only credential sources", async () => {
  const source = { kind: "env", name: "KAFKA_TOKEN", file: "api/.env.local" } as const
  const access = {
    digest: "guidance", gaps: ["Browser login required"],
    proposals: [{ source, purpose: "Read Kafka topics" }, { source: { kind: "aws" as const, profile: "sandbox" }, purpose: "Inspect tables" }],
  }
  using surface = await open({ ...runningView, access })
  expect(surface.text()).not.toMatch(/Browser login required|KAFKA_TOKEN|of 2 allowed|Review credentials/)
  await surface.goTo("Machine access")
  await surface.press("return")
  expect(surface.spans().find(({ text }) => text.includes("Browser login required"))?.fg.equals(theme.text)).toBe(true)
  expect(surface.text()).not.toContain("Unmet need:")
  for (const shown of ["KAFKA_TOKEN", "api/.env.local", "Read Kafka topics", "AWS profile sandbox", "Not available on machines"]) expect(surface.text()).toContain(shown)
  expect(surface.text()).not.toMatch(/KAFKA_TOKEN (on|off)|Select all|Save selection|Decline all/)
  expect(surface.sent()).toEqual([])
})

test("a project that is set up can turn on setup of each opened project, and off while a setup runs", async () => {
  using surface = await open(runningView)
  await surface.goTo("Set up each project you open")
  await surface.press("return")
  expect(surface.sent()).toEqual([])
  for (const shown of ["files and Git history", "setup script", "credentials", "AWS charges", ".env file goes only if"]) expect(surface.text()).toContain(shown)
  await surface.goTo("Turn on")
  await surface.press("return")
  const account = { confirmedAccount: CLOUD_AGENTS_ACCOUNT, region: "us-west-2" }
  expect(surface.sent()).toEqual([{ type: "cloud_agents.automatic", enabled: true, ...account }])
  await surface.publish({ ...setupView({ state: "preparing", builds: 0 }), automatic: { account: CLOUD_AGENTS_ACCOUNT, region: account.region, profile: "sandbox" } })
  await surface.goTo("Set up each project you open")
  await surface.press("return")
  expect(surface.sent().at(-1)).toEqual({ type: "cloud_agents.automatic", enabled: false, ...account })
})

test("a removal names what goes and what stayed, and its first control keeps everything", async () => {
  using surface = await open(runningView)
  await surface.goTo("Remove from AWS")
  await surface.press("return")
  expect(surface.text()).toContain("Machine images 2")
  expect(surface.text()).toContain("Also remove 1 other installation of Flywheel Off The shared bucket and build role stay.")
  await surface.goTo("Cancel")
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
  await surface.goTo("Also remove 1 other installation")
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
  expect(surface.text()).toContain("You can close this window.")
  expect(surface.text()).not.toContain("Back")
  await surface.press("escape")
  expect(surface.modal.stack).toHaveLength(0)
})

test("Back works while an act waits for its answer, and a second act does not start", async () => {
  using surface = await open(newProjectView, { silent: true })
  await surface.press("return")
  await surface.goTo("Set up cloud agents")
  await surface.press("return", "return")
  expect(surface.sent()).toHaveLength(1)
  await surface.press("escape")
  expect(surface.text()).toContain("so many can work at once")
  await surface.press("escape")
  expect(surface.modal.stack).toHaveLength(0)
})

test("a failed sign-in of another page is not repeated", async () => {
  using surface = await open({ ...runningView, ended: { kind: "sign-in", at: CLOUD_AGENTS_NOW, problem: { message: "The sign-in did not end in time.", signIn: "sandbox" } } })
  expect(surface.text()).not.toContain("The sign-in did not end in time.")
})

test("a total without a price says that it is not known", async () => {
  using surface = await open({ ...runningView, usdPerMachineHour: null, machines: runningView.machines && { ...runningView.machines, today: null } })
  expect(surface.text()).toContain("Cost today, all projects not known yet")
  expect(surface.text()).not.toContain("$")
})

test("a refused act says why, and the control works again", async () => {
  using surface = await open(runningView, { refusal: "The account changed." })
  await surface.press("return")
  expect(surface.spans().find(({ text }) => text.includes("The account changed."))?.fg.equals(theme.error)).toBe(true)
  await surface.press("return")
  expect(surface.sent()).toHaveLength(2)
})

test("a rebuild asks first, with the files, the model, and the charges", async () => {
  using surface = await open(runningView)
  await surface.goTo("Rebuild image")
  await surface.press("return")
  expect(surface.sent()).toEqual([])
  for (const shown of ["1,234 files", "gpt-6 reads the project", "It uses your plan or API key.", "AWS charges for up to 4 image builds."]) expect(surface.text()).toContain(shown)
  await surface.goTo("Rebuild image")
  await surface.press("return")
  expect(surface.sent()).toEqual([{ type: "cloud_agents.build", confirmedAccount: CLOUD_AGENTS_ACCOUNT }])
})

test("loading credentials and changing machines move no AWS action", async () => {
  using surface = await open({ ...runningView, machines: null }, {}, { width: 80, height: 34 })
  const lines = () => ["Rebuild image", "Change account", "Remove from AWS"].map((label) => surface.lines().findIndex((line) => line.includes(label)))
  const first = lines()
  expect(first).not.toContain(-1)
  const access = { digest: "setup", proposals: [], gaps: ["Browser login required"] }
  await surface.publish({ ...runningView, access })
  expect(surface.text()).toContain("Machine access")
  expect(lines()).toEqual(first)
  const rows = runningView.machines?.rows ?? []
  for (const count of [2, 0, 1, 40]) {
    await surface.publish(machinesView(Array.from({ length: count }, (_, index) => ({ id: `m${index}`, agent: `Agent ${index}`, state: "running", ranMs: 0, ...rows[index] }))))
    expect(surface.text()).toContain(count === 0 ? "No machine runs now" : `${count} machine`)
    expect(lines()).toEqual(first)
  }
})

test("a live update moves no line and keeps the cursor, and the machines are watched only while open", async () => {
  using surface = await open(runningView, {}, { width: 80, height: 34 })
  // Another client can be the one for which the runtime sends the machines, so this one always says that it watches.
  const watches = () => surface.commands.filter(({ type }) => type === "cloud_agents.watch")
  expect(watches()).toEqual([{ type: "cloud_agents.watch", open: true }])
  await surface.goTo("Rebuild image")
  const before = surface.lines()
  const machines = runningView.machines
  if (machines === null) throw new Error("The view has machines")
  await surface.publish({ ...runningView, machines: { ...machines, rows: machines.rows.map((row) => row.id === "m1" ? { ...row, detail: "bun run lint" } : row) } })
  expect(watches()).toHaveLength(1)
  const after = surface.lines()
  expect(after.findIndex((line) => line.includes("> Rebuild image"))).toBe(before.findIndex((line) => line.includes("> Rebuild image")))
  // Another client still watches, so the new connection sees all the machines before it states its own watch.
  surface.lanes.end()
  surface.lanes.open()
  await surface.publish({ ...runningView })
  expect(watches()).toHaveLength(2)
  expect(surface.text()).toContain("> Rebuild image")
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

test("the list of regions keeps the reader's place through equal views", async () => {
  using surface = await open(newProjectView, { regions: Array.from({ length: 17 }, (_, index) => `region-${index}.`) }, { width: 80, height: 18 })
  await surface.press("return")
  await surface.goTo("Region")
  await surface.press("return")
  for (let step = 0; step < 5; step++) await surface.rendered.mockMouse.scroll(20, 8, "down")
  await surface.settle()
  const shown = () => surface.lines().filter((line) => line.includes("region-"))
  const place = shown()
  expect(place.join("\n")).not.toContain("region-0.")
  await surface.publish({ ...newProjectView })
  expect(shown()).toEqual(place)
})

test("the first key after the highlighted control left opens nothing", async () => {
  using surface = await open(accountReadyView)
  for (let step = 0; step < 12 && !surface.text().includes("> Change account"); step++) await surface.press("down")
  expect(surface.text()).toContain("> Change account")
  await surface.publish(setupView({ state: "preparing", builds: 0 }))
  expect(surface.text()).not.toContain("Change account")
  const shown = surface.text()
  await surface.press("return")
  expect([surface.text(), surface.sent()]).toEqual([shown, []])
  await surface.publish(accountReadyView)
  expect(surface.text()).not.toContain("> Change account")
})
