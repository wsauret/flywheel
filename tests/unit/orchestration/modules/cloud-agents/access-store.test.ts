import { expect, test } from "bun:test"
import { readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import { AccessAssessmentSchema, AccessSourceSchema } from "../../../../../src/protocol/modules/cloud-agents/access.js"
import { createAccessStore } from "../../../../../src/orchestration/modules/cloud-agents/control/access-store.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporary = temporaryDirectories()
const destination = { account: "111122223333", region: "us-west-2" }
const source = { kind: "env", name: "KAFKA_TOKEN", file: ".env" } as const
const other = { ...source, file: "api/.env" }
const assessment = { digest: "context", proposals: [{ source, purpose: "Read topics" }], gaps: [] }

test("assessments cannot contain ambiguous destinations or secret assignments", () => {
  const accepts = Schema.is(AccessAssessmentSchema)
  expect(accepts(assessment)).toBe(true)
  expect(accepts({ ...assessment, proposals: [...assessment.proposals, { source: other, purpose: "List topics" }] })).toBe(false)
  expect(accepts({ ...assessment, gaps: ["PASSWORD=example"] })).toBe(false)
  expect(accepts({ ...assessment, gaps: ["Bearer " + "a".repeat(16)] })).toBe(false)
  expect(accepts({ ...assessment, proposals: [{ source, purpose: "Use https://example.invalid" }] })).toBe(false)
})

test("only portable project credentials can be proposed", () => {
  const accepts = Schema.is(AccessSourceSchema)
  for (const name of ["GITHUB_TOKEN", "AWS_SESSION_TOKEN", "OPENAI_API_KEY", "FLYWHEEL_TOKEN", "CUSTOM_MCP_KEY", "NODE_OPTIONS", "LD_PRELOAD", "HOME"]) expect(accepts({ kind: "env", name })).toBe(false)
  for (const file of ["/.env", "dir/../.env", ".env.local/secret.txt", "secret.txt", ".env\n"]) expect(accepts({ ...source, file })).toBe(false)
  for (const path of [".ssh/key.pem", ".aws/credentials", ".config/gh/hosts.yml", ".flywheel/auth.json", ".config/../key.pem", ".profile", ".config/kafka/token\n"]) expect(accepts({ kind: "file", path })).toBe(false)
  for (const profile of ["--debug", "file://path", "one\ntwo"]) expect(accepts({ kind: "aws", profile })).toBe(false)
  expect(accepts({ kind: "file", path: ".config/confluent/config.json" })).toBe(true)
  expect(accepts({ kind: "aws", profile: "sandbox" })).toBe(true)
  expect(accepts({ kind: "aws", profile: "npm_" + "a".repeat(20) })).toBe(false)
})

test("only the current assessment for this project, destination and lane is available", async () => {
  const home = temporary("project-access-")
  const store = createAccessStore(home, "dev")
  const read = () => createAccessStore(home, "dev").read("/project", destination)
  await store.assess("/project", destination, assessment)
  expect(read()).toEqual(assessment)
  const injected = { ...assessment, proposals: [{ source: { ...source, value: "synthetic" }, purpose: "Read topics" }] }
  await expect(store.assess("/project", destination, injected)).rejects.toThrow("Invalid credential")
  expect(read()).toEqual(assessment)
  expect(store.read("/other", destination)).toBeUndefined()
  expect(store.read("/project", { ...destination, account: "222233334444" })).toBeUndefined()
  expect(store.read("/project", { ...destination, region: "us-east-1" })).toBeUndefined()
  expect(createAccessStore(home, "installed").read("/project", destination)).toBeUndefined()
  const moved = { ...destination, account: "222233334444" }
  await store.assess("/project", moved, assessment)
  expect(read()).toBeUndefined()
  await store.assess("/other", destination, assessment)
  await store.remove(destination.account)
  expect(store.read("/other", destination)).toBeUndefined()
  expect(store.read("/project", moved)).toEqual(assessment)
})

test("one project's unreadable assessment cannot interfere with another project", async () => {
  const home = temporary("project-access-")
  const store = createAccessStore(home, "dev")
  await store.assess("/broken", destination, assessment)
  const folder = join(home, "cloud-agents")
  const file = readdirSync(folder, { recursive: true, encoding: "utf8" }).find(path => path.endsWith(".json"))
  if (!file) throw new Error("Missing assessment")
  writeFileSync(join(folder, file), "not JSON")
  expect(() => store.read("/broken", destination)).toThrow()
  await store.assess("/other", destination, assessment)
  expect(store.read("/other", destination)).toEqual(assessment)
})
