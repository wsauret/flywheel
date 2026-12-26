import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { bucketName } from "../../../../../src/orchestration/modules/cloud-agents/account/account-objects.js"
import { createAwsClient } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-client.js"
import { buildImage } from "../../../../../src/orchestration/modules/cloud-agents/image/image-build.js"
import { createImageStore } from "../../../../../src/orchestration/modules/cloud-agents/image/image-store.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { fakeFetch } from "../../../../helpers/fake-fetch.js"
import { ACCOUNT, fakeAws, REGION, signIn, type FakeAws } from "./_fake-aws.js"

const temporary = temporaryDirectories()

/** Runs one build that AWS ends as failed, and answers what Flywheel keeps of it. */
async function failedBuild(aws: FakeAws, end: { readonly log: readonly string[]; readonly stateReason?: string; readonly fetch?: typeof fetch }) {
  const root = temporary("image-build-")
  const store = createImageStore(root, "installed")
  const { signal } = new AbortController()
  aws.buckets.set(bucketName(ACCOUNT, REGION), { tags: {}, objects: new Set() })
  await buildImage({
    aws: createAwsClient({ credentials: signIn(), region: REGION, signal, fetch: end.fetch ?? aws.fetch, openBucket: aws.openBucket }),
    store, signal,
    // The build ends while Flywheel waits to look at it again.
    sleep: async () => {
      const [arn = "", image] = [...aws.images][0] ?? []
      aws.endBuild(arn, "FAILED", end.log)
      const version = image?.versions.at(-1)
      if (version !== undefined && end.stateReason !== undefined) version.stateReason = end.stateReason
    },
  }, { account: ACCOUNT, lane: "installed", installation: await store.identify(), projectRoot: "/work/app" }, {
    file: new Blob(["zip"]), inputs: { setupScript: "a", dependencyFiles: "b", recipe: "1", commit: "c", head: "head-1" }, [Symbol.asyncDispose]: async () => {},
  }, () => {})
  const directory = join(root, "cloud-agents")
  const stored = readdirSync(directory).map((file) => readFileSync(join(directory, file), "utf8")).join("\n")
  return { failure: store.imageOf("/work/app", { account: ACCOUNT, region: REGION })?.image.failure, stored }
}

test("a failed build keeps its log and its reason without the secrets in them", async () => {
  const accessKey = `AKIA${"A1".repeat(8)}`
  const token = `ghp_${"A1b2C3d4E5".repeat(4)}`
  const { failure, stored } = await failedBuild(fakeAws(), { log: ["step 1", `using ${token}`, "missing-tool: not found"], stateReason: `The setup script failed with ${accessKey}.` })
  expect(failure?.log).toMatch(/^step 1\nusing .+\nmissing-tool: not found$/)
  expect(failure?.reason).toStartWith("The setup script failed with ")
  expect(stored).toContain("missing-tool: not found")
  for (const secret of [accessKey, token]) expect(stored).not.toContain(secret)
})

test("a secret at the place where a long log is cut leaves no part of itself", async () => {
  const token = `ghp_${"A1b2C3d4E5".repeat(4)}`
  const { failure, stored } = await failedBuild(fakeAws(), { log: [token, "x".repeat(15_979)] })
  expect(failure?.log).toEndWith("x".repeat(15_979))
  expect(stored).not.toContain(token.slice(-10))
})

test("the log of a failed build is found behind empty pages, and an empty stream ends the search", async () => {
  const aws = fakeAws()
  // CloudWatch can answer a page without events while older ones exist. At the start of a stream it repeats the token it got.
  const older = new Map([["", "b/1"], ["b/1", "b/2"], ["b/2", "b/3"]])
  const asked: string[] = []
  const pagedFetch = (filled: string) => fakeFetch(async (input, init) => {
    if (new Headers(init?.headers).get("x-amz-target") !== "Logs_20140328.GetLogEvents") return await aws.fetch(input, init)
    const { nextToken = "" }: { nextToken?: string } = JSON.parse(String(init?.body))
    asked.push(nextToken)
    const page = nextToken === filled ? await (await aws.fetch(input, init)).json() : { events: [] }
    return Response.json({ ...page, nextBackwardToken: older.get(nextToken) ?? nextToken })
  })
  const log = ["step 1", "missing-tool: not found"]
  expect((await failedBuild(aws, { log, fetch: pagedFetch("b/2") })).failure?.log).toBe("step 1\nmissing-tool: not found")
  expect(asked).toEqual(["", "b/1", "b/2"])

  asked.length = 0
  aws.images.clear()
  expect((await failedBuild(aws, { log, fetch: pagedFetch("none") })).failure).toEqual({ at: expect.any(Number), inputs: expect.any(Object), reason: "The container image build failed." })
  expect(asked).toEqual(["", "b/1", "b/2", "b/3"])
})
