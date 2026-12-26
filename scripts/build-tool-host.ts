/** Builds the tool host of cloud machines (ARCH-TOOLS-093): one archive of JavaScript, wasm files, and the ripgrep addon,
 *  for the Bun runtime of a machine image. Equal source gives equal bytes, on every host and from every directory, so its
 *  digest names a build.
 *
 *  Usage: bun run scripts/build-tool-host.ts --out=<directory> [--platform-arch=linux-arm64]
 *
 *  A release carries the archive in the native directory of every target. A source run builds it from its own tree with
 *  this script (`tool-host-bundle.ts`). */

import type { BunPlugin } from "bun"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { isBuiltin } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { sourceCheckout } from "../src/infra/platform/cli-subprocess.js"
import { TOOL_HOST_ARCHIVE, TOOL_HOST_MANIFEST, TOOL_HOST_PLATFORM, type ToolHostManifest } from "../src/orchestration/modules/cloud-agents/connection/tool-host-bundle.js"
import { ripgrepAddonName, ripgrepAddonPath, treeSitterWasmAssets } from "./binary-native-assets.js"
import { patchBundleScript, unrewrittenAssetBindings } from "./bundle-asset-patch.js"

const ROOT = join(import.meta.dir, "..")

/** The entry first, and then each Worker that its tools start. The names in the archive are their base names. */
const ENTRIES = [
  "src/orchestration/modules/cloud-agents/tool-host/main.ts",
  "src/orchestration/agent-runtime/tools/bash/private-copy/bash-private-copy-worker.ts",
  "src/orchestration/agent-runtime/tools/edit/streaming-edit-validation-worker.ts",
] as const

/** Leaves the image decoder out. The project's computer fits each image that a machine returns, and without the decoder's
 *  native library its script would make Bun install the library from the network on the machine. */
const withoutImageDecoder: BunPlugin = {
  name: "without-image-decoder",
  setup(build) {
    build.onResolve({ filter: /^sharp$/ }, () => ({ path: "sharp", namespace: "absent" }))
    build.onLoad({ filter: /.*/, namespace: "absent" }, () => ({ contents: "export default undefined", loader: "js" }))
  },
}

/** The packages that a script loads by name. Bun installs a package that it does not find beside a script, so a machine
 *  would run code that no build holds. */
export function packagesNamedIn(source: string): readonly string[] {
  return new Bun.Transpiler({ loader: "js" }).scanImports(source).map(({ path }) => path).filter((path) => !path.startsWith(".") && !isBuiltin(path))
}

interface ArchiveFile {
  readonly path: string
  readonly bytes: Uint8Array
}

/** One tar archive in which nothing but the names and the bytes of the files counts: no time, owner, or order of a disk. */
export function reproducibleTar(files: readonly ArchiveFile[]): Uint8Array {
  const BLOCK = 512
  const blocks: Uint8Array[] = []
  for (const { path, bytes } of files.toSorted((a, b) => (a.path < b.path ? -1 : 1))) {
    const header = Buffer.alloc(BLOCK)
    if (Buffer.byteLength(path) > 100) throw new Error(`The path ${path} is too long for the tool host archive.`)
    header.write(path, 0)
    header.write("0000644\0", 100)
    header.write("0000000\0", 108)
    header.write("0000000\0", 116)
    header.write(`${bytes.byteLength.toString(8).padStart(11, "0")}\0`, 124)
    header.write("00000000000\0", 136)
    header.write("        ", 148)
    header.write("0", 156)
    header.write("ustar\u000000", 257)
    const sum = header.reduce((total, byte) => total + byte, 0)
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148)
    blocks.push(header, bytes, new Uint8Array((BLOCK - bytes.byteLength % BLOCK) % BLOCK))
  }
  return Buffer.concat([...blocks, new Uint8Array(2 * BLOCK)])
}

/** Gives each chunk the number in which the entries lead to it. Bun hashes the place of a module on this computer into the
 *  name of its chunk, so the same source gets other names in another directory. */
export function numberChunks(scripts: ReadonlyMap<string, string>, entries: readonly string[]): ReadonlyMap<string, string> {
  const chunk = /chunk-[a-z0-9]+\.js/g
  const names = new Map<string, string>(entries.map((entry) => [entry, entry]))
  for (const name of names.keys()) {
    for (const [reference] of scripts.get(name)?.matchAll(chunk) ?? []) if (!names.has(reference)) names.set(reference, `chunk-${names.size}.js`)
  }
  return new Map([...names].map(([name, numbered]) => {
    const source = scripts.get(name)
    if (source === undefined) throw new Error(`The tool host names the script ${name}, which its bundle does not hold.`)
    return [numbered, source.replace(chunk, (reference) => names.get(reference) ?? reference)]
  }))
}

/** Bundles the tree at `root`. `checkout` holds the packages and the prebuilt addon, which a source snapshot does not copy. */
async function bundledFiles(root: string, checkout: string, platformArch: string): Promise<readonly ArchiveFile[]> {
  const outdir = await mkdtemp(join(tmpdir(), "flywheel-tool-host-"))
  try {
    const built = await Bun.build({
      entrypoints: ENTRIES.map((entry) => join(root, entry)),
      root,
      outdir,
      naming: { entry: "[name].[ext]", chunk: "chunk-[hash].[ext]" },
      target: "bun",
      splitting: true,
      minify: true,
      plugins: [withoutImageDecoder],
      conditions: ["browser"],
      define: {
        "process.env.NODE_ENV": JSON.stringify("production"),
        "process.env.FLYWHEEL_PLATFORM_ARCH": JSON.stringify(platformArch),
      },
    })
    if (!built.success) throw new Error(built.logs.map(String).join("\n"))
    const wasm = treeSitterWasmAssets(checkout)
    const canonicalAssetNames = new Set(wasm.map(({ name }) => name))
    const scripts = new Map(await Promise.all(built.outputs.filter(({ path }) => path.endsWith(".js")).map(async (output) => {
      const { source } = patchBundleScript(await output.text(), { platformArch, canonicalAssetNames, beside: "script" })
      const left = unrewrittenAssetBindings(source)
      if (left.length > 0) throw new Error(`${basename(output.path)} names files that the tool host does not carry: ${left.join(", ")}`)
      const packages = packagesNamedIn(source)
      if (packages.length > 0) throw new Error(`${basename(output.path)} loads packages that the tool host does not carry: ${packages.join(", ")}`)
      return [basename(output.path), source] as const
    })))
    const native = (name: string): string => `native/${platformArch}/${name}`
    return [
      ...[...numberChunks(scripts, ENTRIES.map((entry) => `${basename(entry, ".ts")}.js`))].map(([path, source]) => ({ path, bytes: Buffer.from(source) })),
      ...await Promise.all(wasm.map(async ({ name, source }) => ({ path: native(name), bytes: await readFile(source) }))),
      { path: native(ripgrepAddonName(platformArch)), bytes: await readFile(ripgrepAddonPath(checkout, platformArch)) },
    ]
  } finally {
    await rm(outdir, { recursive: true, force: true })
  }
}

/** Writes the archive and its manifest into `directory`. Each file appears complete or not at all. */
export async function buildToolHost(directory: string, platformArch: string = TOOL_HOST_PLATFORM, root = ROOT): Promise<ToolHostManifest> {
  const tar = reproducibleTar(await bundledFiles(root, sourceCheckout(), platformArch))
  const archive = Bun.gzipSync(Uint8Array.from(tar), { level: 9 })
  // The header names the system that compressed the file. 255 is the format's word for an unknown one (RFC 1952).
  archive[9] = 255
  const manifest: ToolHostManifest = {
    digest: createHash("sha256").update(tar).digest("hex").slice(0, 16),
    sha256: createHash("sha256").update(archive).digest("hex"),
    bytes: archive.byteLength,
    runtime: Bun.version,
  }
  await mkdir(directory, { recursive: true })
  for (const [name, content] of [[TOOL_HOST_ARCHIVE, archive], [TOOL_HOST_MANIFEST, `${JSON.stringify(manifest)}\n`]] as const) {
    const pending = join(directory, `.${name}.${process.pid}`)
    await writeFile(pending, content)
    await rename(pending, join(directory, name))
  }
  return manifest
}

if (import.meta.main) {
  const option = (name: string): string | undefined => process.argv.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3)
  const out = option("out")
  if (out === undefined) throw new Error("--out=<directory> is required")
  const manifest = await buildToolHost(out, option("platform-arch"))
  console.log(`Tool host ${manifest.digest}: ${(manifest.bytes / 1024 / 1024).toFixed(1)} MB in ${dirname(join(out, TOOL_HOST_ARCHIVE))}`)
}
