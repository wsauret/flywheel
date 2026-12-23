/** Materializes the measurement driver of a published release and its hashed manifest in scratch.
 * Run with `bun run tests/release/lib/materialize-revision-driver.ts --tag <published-tag> --source <checkout of the tag> --archive <archive> --out <scratch-directory>`.
 * The checkout supplies the published reconciliation client.
 * It needs installed dependencies; the script changes neither the checkout nor the archive. */
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"

const { values } = parseArgs({ args: Bun.argv.slice(2), options: {
  source: { type: "string" }, archive: { type: "string" }, out: { type: "string" },
  tag: { type: "string" },
} })
if (!values.tag || !values.source || !values.archive || !values.out) throw new Error("--tag, --source, --archive, and --out are required")
const sourceRoot = resolve(values.source)
const candidateRoot = resolve(import.meta.dir, "../../..")
const outputRoot = resolve(values.out)
const tagIdentity = Bun.spawnSync(["git", "rev-parse", `${values.tag}^{commit}`], { cwd: sourceRoot, windowsHide: true, stderr: "inherit" })
if (tagIdentity.exitCode !== 0) throw new Error("published source tag cannot be resolved")
const revision = tagIdentity.stdout.toString().trim()
const identity = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: sourceRoot, windowsHide: true, stderr: "inherit" })
if (identity.exitCode !== 0 || identity.stdout.toString().trim() !== revision) throw new Error(`source checkout must be ${revision}`)

function hash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

mkdirSync(outputRoot, { recursive: true })
const scenario = join(candidateRoot, "tests/release/scenarios/chat-runner-reconciliation.ts")
const isolated = join(candidateRoot, "tests/release/lib/isolated-serve.ts")
const scenarioCopy = join(outputRoot, "published-reconciliation.ts")
// Both variants measure the same open-to-ready interval; only the tagged client's wire decoder differs.
let scenarioSource = replace(readFileSync(scenario, "utf8"),
  'import { runRevisionDriver } from "../lib/revision-driver.js"\n', "")
scenarioSource = replace(scenarioSource, '  if (context.measurementRole === "baseline") return runRevisionDriver(context, "runner-reconciliation")\n', "")
writeFileSync(scenarioCopy, absoluteImports(scenarioSource, join(sourceRoot, "tests/release/scenarios/chat-runner-reconciliation.ts"), {
  "../lib/isolated-serve.js": isolated,
}, pathsAtRevision()))
const entrypoint = join(outputRoot, "published-driver.ts")
writeFileSync(entrypoint, [
  "import { readFileSync, writeFileSync } from 'node:fs'",
  `import { runChatRunnerReconciliationScenario } from ${JSON.stringify(scenarioCopy)}`,
  `import { createTimeline } from ${JSON.stringify(join(sourceRoot, "tests/release/lib/timeline.ts"))}`,
  "const input = JSON.parse(readFileSync(process.argv[2]!, 'utf8'))",
  "if (input.scenario !== 'runner-reconciliation') throw new Error('unsupported published scenario')",
  "const result = await runChatRunnerReconciliationScenario({ ...input.context, timeline: createTimeline() })",
  "writeFileSync(input.output, JSON.stringify(result))",
].join("\n"))
// The cache outlives either checkout. Bundle the client with its package
// dependencies rather than retaining imports into their trees.
const build = await Bun.build({
  entrypoints: [entrypoint], outdir: outputRoot, target: "bun", conditions: ["browser"],
})
if (!build.success) throw new AggregateError(build.logs, "published driver bundle failed")
const bundledEntrypoint = join(outputRoot, "published-driver.js")
const manifest = join(outputRoot, "published-driver.json")
writeFileSync(manifest, `${JSON.stringify({
  sourceRevision: revision, sourceRoot: outputRoot, releaseTag: values.tag, entrypoint: bundledEntrypoint,
  driverSha256: hash(bundledEntrypoint), archiveSha256: hash(resolve(values.archive)), archivePath: resolve(values.archive),
  files: build.outputs.filter(output => output.path !== bundledEntrypoint).map(output => ({ path: output.path, sha256: hash(output.path) })),
}, null, 2)}\n`)
console.log(`FLYWHEEL_RELEASE_PUBLISHED_DRIVER=${manifest}`)

/** Exact replacements fail closed when a retained source no longer has the measured shape. */
function replace(source: string, before: string, after: string): string {
  if (source.split(before).length !== 2) throw new Error(`revision driver replacement is not unique: ${before}`)
  return source.replace(before, after)
}

/** Re-roots each relative import of `source` as if it sat at `original` in the source checkout.
 * `earlierPaths` maps a candidate path to the path that the same file had in the source revision,
 * so an import of a file that moved after that revision still reaches the file in the source checkout. */
function absoluteImports(source: string, original: string, overrides: { readonly [specifier: string]: string }, earlierPaths: ReadonlyMap<string, string>): string {
  return source.replace(/from (["'])(\.\.?\/[^"']+)\1/gu, (_match, _quote: string, specifier: string) => {
    const override = overrides[specifier]
    if (override !== undefined) return `from ${JSON.stringify(override)}`
    const path = relative(sourceRoot, resolve(dirname(original), specifier)).replaceAll("\\", "/")
    const stem = path.replace(/\.js$/u, "")
    const earlier = earlierPaths.get(path) ?? [".ts", ".tsx"].map(extension => earlierPaths.get(stem + extension)?.replace(/\.tsx?$/u, ".js")).find(Boolean)
    return `from ${JSON.stringify(join(sourceRoot, earlier ?? path))}`
  })
}

/** Candidate path to source-revision path for every file that Git sees as renamed since the source revision. */
function pathsAtRevision(): ReadonlyMap<string, string> {
  const diff = Bun.spawnSync(["git", "diff", "-M", "--name-status", "--diff-filter=R", revision, "HEAD"], { cwd: candidateRoot, windowsHide: true, stderr: "inherit" })
  if (diff.exitCode !== 0) throw new Error(`renames since ${revision} cannot be read`)
  const paths = new Map<string, string>()
  for (const line of diff.stdout.toString().split("\n")) {
    const [status, earlier, current] = line.split("\t")
    if (status?.startsWith("R") && earlier && current) paths.set(current, earlier)
  }
  return paths
}

