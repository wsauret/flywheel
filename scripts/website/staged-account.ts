/** The invented account of the scenes that spend nothing: its profiles, its ChatGPT logins, and its older chats. */
import { cpSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { AuthProfileStore } from "../../src/infra/providers/auth/store/auth-profile-store.js"
import { appendCredentialInstanceWithReceipt } from "../../src/infra/providers/auth/store/auth-store-mutations.js"

/** The store rejects a request without these claims; no server ever checks the signature. */
function placeholderToken(account: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return [part({ alg: "none" }), part({ "https://api.openai.com/auth": { chatgpt_account_id: account } }), "placeholder"].join(".")
}

export interface StagedProfile {
  readonly id: string
  /** The addresses of its ChatGPT logins, which are also their account ids. */
  readonly accounts: readonly string[]
}

export interface PastChat {
  readonly name: string
  readonly profile: string
  readonly hoursAgo: number
  readonly turns: readonly (readonly [person: string, agent: string])[]
}

/** Runs one command to its end, and fails with what it printed. */
export async function runToEnd(command: readonly string[], options: { cwd?: string; stdin?: string } = {}): Promise<string> {
  const child = Bun.spawn([...command], { cwd: options.cwd, stdin: new Blob([options.stdin ?? ""]), stdout: "pipe", stderr: "pipe", windowsHide: true })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (exitCode !== 0) throw new Error(`${command.join(" ")} failed (${exitCode})\n${stdout}\n${stderr}`)
  return stdout
}

/** The first profile is the active one. */
export async function writeProfiles(home: string, profiles: readonly StagedProfile[]): Promise<void> {
  const store = new AuthProfileStore(join(home, ".flywheel"))
  let logins = 0
  for (const { id, accounts } of profiles) {
    const access = await store.create(id, id)
    try {
      for (const account of accounts) {
        await appendCredentialInstanceWithReceipt("chatgpt", {
          // The Usage screen lists equal providers by id, so the ids keep the accounts in their written order.
          id: `00000000-0000-4000-8000-${String(++logins).padStart(12, "0")}`, identity: account,
          credential: { type: "oauth", access: placeholderToken(account), refresh: "placeholder", expires: Date.now() + 30 * 86_400_000, accountId: account },
        }, access, () => "subscription")
      }
    } finally {
      access.close()
    }
  }
  const [active] = profiles
  if (active !== undefined) await store.writeStickyProfile(active.id)
}

const SHOP = join(import.meta.dir, "shop")
const COMMITS = [
  { branch: "main", message: "Order service: checkout, refunds, list, and export" },
  { branch: "discount-codes", message: "Take discount codes at checkout" },
] as const

/** Writes the sample shop as a repository whose last commit is that of the branch. The branch holds the planted
 *  defects that the live review finds. */
export async function writeProject(project: string, branch: (typeof COMMITS)[number]["branch"]): Promise<void> {
  mkdirSync(project, { recursive: true })
  const git = (...args: string[]) => runToEnd(["git", ...args], { cwd: project })
  await git("init", "--quiet", "--initial-branch", "main")
  await git("config", "user.name", "Robin Hale")
  await git("config", "user.email", "robin@example.com")
  await git("config", "commit.gpgsign", "false")
  for (const commit of COMMITS) {
    if (commit.branch !== "main") await git("switch", "--quiet", "--create", commit.branch)
    cpSync(join(SHOP, commit.branch), project, { recursive: true })
    await git("add", "--all")
    await git("commit", "--quiet", "--message", commit.message)
    if (commit.branch === branch) return
  }
}

export async function writePastChats(home: string, project: string, chats: readonly PastChat[]): Promise<void> {
  await runToEnd([process.execPath, join(import.meta.dir, "write-past-chats.ts"), home, project], { stdin: JSON.stringify(chats) })
}
