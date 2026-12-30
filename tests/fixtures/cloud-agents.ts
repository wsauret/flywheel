import { type CloudAgentsAccountPlan, type CloudAgentsMachine, type CloudAgentsProfiles, type CloudAgentsProjectFiles, type CloudAgentsRemovalPlan, type CloudAgentsView, EMPTY_CLOUD_AGENTS_VIEW } from "../../src/protocol/modules/cloud-agents.js"

/** The time at which every view here is read. */
export const CLOUD_AGENTS_NOW = Date.UTC(2026, 11, 25, 12)
export const CLOUD_AGENTS_ACCOUNT = "111122223333"

export const newProjectView: CloudAgentsView = { ...EMPTY_CLOUD_AGENTS_VIEW, usdPerMachineHour: 0.08 }

/** A project whose account is set up and that has no image yet. */
export const accountReadyView: CloudAgentsView = {
  ...newProjectView,
  project: { profile: "sandbox", region: "us-west-2", account: CLOUD_AGENTS_ACCOUNT, agents: "cloud-machines", environmentFiles: [] },
  image: { state: "none" },
  machines: { rows: [], today: { usd: 0, usdPerHour: 0, at: CLOUD_AGENTS_NOW } },
}

/** A project with an image and two machines that run. */
export const runningView: CloudAgentsView = {
  ...accountReadyView,
  image: { state: "ready", builtAt: CLOUD_AGENTS_NOW - 7_200_000 },
  machines: {
    rows: [
      { id: "m1", agent: "Write the parser", state: "running", detail: "bun run test", memory: { peakBytes: 7987 * 2 ** 20, totalBytes: 8 * 2 ** 30, kills: 1 }, ranMs: 0, runsSince: CLOUD_AGENTS_NOW - 1_800_000 },
      { id: "m2", agent: "Review the design", state: "suspended", ranMs: 600_000 },
    ],
    today: { usd: 0.5, usdPerHour: 0.08, at: CLOUD_AGENTS_NOW },
  },
}

/** The view after the person allowed `files`, from any client. */
export function allowingView(view: CloudAgentsView, ...files: readonly string[]): CloudAgentsView {
  return { ...view, project: view.project && { ...view.project, environmentFiles: files } }
}

/** `runningView` with other machines. */
export function machinesView(rows: readonly CloudAgentsMachine[]): CloudAgentsView {
  return { ...runningView, machines: runningView.machines && { ...runningView.machines, rows } }
}

/** `runningView` after a build of the time `at` failed. */
export const failedAgainView = (at: number): CloudAgentsView =>
  ({ ...runningView, image: { state: "failed", builtAt: 1, failure: { at, message: `Build ${at} failed.`, hasLog: true } } })

export const failedBuildView: CloudAgentsView = {
  ...accountReadyView,
  image: { state: "failed", failure: { at: CLOUD_AGENTS_NOW - 60_000, message: "The setup script failed: apt-get could not find libfoo.", hasLog: true } },
}

/** The unattended setup of `accountReadyView`, as every client sees it. */
export function setupView(setup: Omit<NonNullable<CloudAgentsView["setup"]>, "startedAt">, image: CloudAgentsView["image"] = accountReadyView.image): CloudAgentsView {
  return { ...accountReadyView, image, setup: { startedAt: CLOUD_AGENTS_NOW - 65_000, ...setup } }
}

export const profilesAnswer: CloudAgentsProfiles = { kind: "profiles", profiles: ["default", "sandbox"], chosen: "default", regions: ["us-east-1", "us-west-2"] }

export const planAnswer = {
  kind: "plan", region: "us-west-2", account: CLOUD_AGENTS_ACCOUNT, usdPerMachineHour: 0.08,
  objects: [
    { purpose: "Bucket for the project files, which it keeps for one day", name: "S3 bucket flywheel-111122223333", state: "new" },
    { purpose: "Role that builds the machine image", name: "IAM role flywheel-build", state: "kept" },
  ],
} satisfies CloudAgentsAccountPlan

/** The plan for another account and region than those of the project. */
export const otherAccountPlan = { ...planAnswer, account: "999900001111", region: "us-east-1" }

export const projectFilesAnswer: CloudAgentsProjectFiles = {
  kind: "files", files: 1_234, bytes: 12 * 1024 * 1024, setupScript: true, model: "gpt-6",
  environmentFiles: [".env", "api/.env.local"],
}

export const removalAnswer: CloudAgentsRemovalPlan = {
  kind: "removal", account: CLOUD_AGENTS_ACCOUNT, projects: ["/repo", "/other"],
  own: { images: 2, machines: 1 }, everyone: { images: 5, machines: 3 }, others: 1,
}
