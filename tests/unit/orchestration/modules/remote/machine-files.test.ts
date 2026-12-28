import { expect, test } from "bun:test"
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { accountFiles, awsSignInFile, environmentFiles, repositoryPrivateFiles } from "../../../../../src/orchestration/modules/remote/cli/machine-files.js"
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { ownedCommandResult } from "../../../../helpers/owned-command-fake.js"

const temporary = temporaryDirectories()

function laptop() {
  const accountHome = realpathSync(temporary("machine-files-"))
  const projectRoot = join(accountHome, "app")
  mkdirSync(projectRoot)
  return { accountHome, ...projectFolders(projectRoot), executionCwd: projectRoot, userDataRoot: join(accountHome, ".flywheel") }
}

function cloneFiles(root: string, names: string[]) {
  return { folders: [{ source: root, path: "" }], environments: names.map(name => join(root, name)), isPrivate: async () => true }
}

const machine = { home: "/home/remote", root: "/home/remote/app" }

test("account and sign-in exports omit whole credential entries, including arguments that look like settings", () => {
  const directories = laptop()
  const { accountHome } = directories
  mkdirSync(join(accountHome, ".aws"))
  const profile = "[profile team]\nsso_session = shared\n"
  const session = "[sso-session shared]\nsso_region = us-east-2\nsso_start_url = https://example.test/start\n"
  const defaults = "[default]\nsource_profile = team\nrole_arn = arn:aws:iam::123456789012:role/dev\n"
  writeFileSync(join(accountHome, ".aws/config"), profile + "credential_process = helper\n  --token fixture\n  sso_role_name = argument\naws_secret_access_key: fixture\nregion = us-east-2\n" + session + defaults)
  const clone = join(accountHome, "clone")
  accountFiles(directories, machine.home).find(item => item.to.endsWith("/.aws/config"))?.stage(clone)
  expect(readFileSync(clone, "utf8")).toBe(profile + "region = us-east-2\n" + session + defaults)
  const fresh = join(accountHome, "fresh")
  awsSignInFile(directories, machine.home, "team")?.stage(fresh)
  expect(readFileSync(fresh, "utf8")).toBe(profile + session)
})

test("AWS credential paths stay local across environment files and aliases, while other private files travel", async () => {
  const directories = laptop()
  const { accountHome, projectRoot } = directories
  writeFileSync(join(accountHome, "custom.ini"), "fixture")
  symlinkSync(join(accountHome, "custom.ini"), join(accountHome, "profile.ini"))
  writeFileSync(join(accountHome, "key.p8"), "private key")
  writeFileSync(join(projectRoot, ".env"), "OTHER=~/custom.ini\nKEY=~/key.p8\n")
  writeFileSync(join(projectRoot, ".env.local"), "AWS_SHARED_CREDENTIALS_FILE=~/profile.ini\n")
  const items = await environmentFiles(directories, projectRoot, machine, cloneFiles(projectRoot, [".env", ".env.local"]))
  expect(items.map(item => item.to)).toEqual([`${machine.root}/.env`, `${machine.root}/.env.local`, `${machine.home}/key.p8`])
  const staged = join(accountHome, "staged")
  items.at(-1)?.stage(staged)
  expect(readFileSync(staged, "utf8")).toBe("private key")
})

for (const mode of ["fresh", "clone"]) {
  test(`${mode} keeps inline AWS credentials local and holds even a credentials-only file out of the ordinary tree`, async () => {
    const directories = laptop()
    const { accountHome, projectRoot } = directories
    const value = crypto.randomUUID()
    const ordinary = "AWS_PROFILE=team\r\nAPP_KEY=private\r\n"
    writeFileSync(join(accountHome, "private.txt"), value)
    writeFileSync(join(projectRoot, ".env"), [
      `\uFEFFAWS_ACCESS_KEY_ID=${value}`,
      `  export AWS_SECRET_ACCESS_KEY = "${value}\n${value}" # comment`,
      "AWS_BEARER_TOKEN_BEDROCK=~/private.txt",
      "AWS_SECRET_ACCESS_KEY: ~/private.txt",
      ordinary,
    ].join("\r\n"))
    writeFileSync(join(projectRoot, ".env.local"), [
      `AWS_SECRET_ACCESS_KEY: ${value}`,
      `AWS_BEARER_TOKEN_BEDROCK=${value}`,
      `export\vAWS_SESSION_TOKEN\n:\t'${value}\n${value}'`,
      `AWS_SECURITY_TOKEN:\n${value}`,
      `AWS_SESSION_TOKEN='${value}'`,
      `AWS_SESSION_TOKEN=${value}`,
    ].join("\n"))
    const project = mode === "fresh"
      ? await repositoryPrivateFiles(projectRoot, async () => ownedCommandResult(".env\0.env.local\0"))
      : cloneFiles(projectRoot, [".env", ".env.local"])
    const files = await environmentFiles(directories, projectRoot, machine, project)
    expect(files.map(file => file.path)).toStrictEqual([".env", ".env.local"])
    for (const file of files) {
      const staged = join(accountHome, `staged${file.path}`)
      file.stage(staged)
      const copy = readFileSync(staged, "utf8")
      expect(copy.includes(value)).toBe(false)
      expect(copy === (file.path === ".env" ? ordinary : "")).toBe(true)
    }
  })
}

test("a credential file inside the project cannot fall through to the ordinary clone tree", async () => {
  const directories = laptop()
  const { projectRoot } = directories
  writeFileSync(join(projectRoot, "custom.ini"), "fixture")
  writeFileSync(join(projectRoot, ".env"), "AWS_SHARED_CREDENTIALS_FILE=custom.ini\n")
  await expect(environmentFiles(directories, projectRoot, machine, cloneFiles(projectRoot, [".env"]))).rejects.toThrow("outside the project")
  const fresh = await repositoryPrivateFiles(projectRoot, async () => ownedCommandResult(".env\0"))
  expect((await environmentFiles(directories, projectRoot, machine, fresh)).map(file => file.path)).toEqual([".env"])

  const data = join(directories.userDataRoot, "projects", "app-01234567")
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, "custom.ini"), "fixture")
  writeFileSync(join(projectRoot, ".env"), `AWS_SHARED_CREDENTIALS_FILE=${join(data, "custom.ini")}\n`)
  const project = cloneFiles(projectRoot, [".env"])
  project.folders.push({ source: data, path: "nested/.flywheel" })
  await expect(environmentFiles(directories, projectRoot, machine, project)).rejects.toThrow("outside the project")

  // Setup can clone a different project from the one where it started.
  writeFileSync(join(projectRoot, ".env"), "AWS_SHARED_CREDENTIALS_FILE=nested/.flywheel/custom.ini\n")
  await expect(environmentFiles(directories, projectRoot, machine, project)).rejects.toThrow("outside the project")
})
