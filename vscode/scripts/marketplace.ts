/**
 * Uploads the extension of one public release to the VS Code Marketplace.
 *
 * `.github/workflows/vscode-marketplace.yml` runs it, because the Marketplace
 * gives its credential only to that workflow. `bun run publish:extension` at
 * the repository root starts the workflow.
 *
 * Without a tag it obtains the credential and uploads nothing. With a tag it
 * uploads the package that the release published, byte for byte: two builds of
 * one source differ, so it never builds the package again. Each step must
 * succeed before the next one starts: the digest that the release states, the
 * installation of that public release with one attach by this source, the
 * upload, and the Marketplace serving the version.
 *
 * Usage:
 *   bun run scripts/marketplace.ts [v0.1.8]
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Schema } from "effect"

import { VSCODE_EXTENSION_PACKAGE } from "../../scripts/release-contract.js"
import { downloadReleaseAsset } from "../../scripts/release-repo.js"
import { parseSemanticVersion } from "../../scripts/release-version.js"
import manifest from "../package.json"

const ROOT = resolve(import.meta.dir, "..")
const CHECKSUMS = "SHASUMS256.txt"
/** The Marketplace verifies an upload before it serves it, which took about 7 minutes on 2027-01-01. */
const SERVED_POLL_MS = 30_000
const SERVED_POLLS = 60

export interface PublicationBoundaries {
  readonly download: (tag: string, asset: string, destination: string) => Promise<void>
  /** Runs one command in `vscode/`. Throws when it fails. */
  readonly run: (command: readonly string[]) => void
  /** Every version that the Marketplace serves. */
  readonly servedVersions: () => Promise<readonly string[]>
  readonly wait: (milliseconds: number) => Promise<void>
}

/** Uploads the extension of release `tag`, with `directory` for its downloads, and returns when the Marketplace serves
 *  it. Throws at the first step that fails. A repeated call never uploads one version twice. */
export async function publishRelease(tag: string, directory: string, boundaries: PublicationBoundaries): Promise<void> {
  const version = parseSemanticVersion(tag)?.canonical
  if (version === undefined || tag !== `v${version}`) throw new Error(`${tag} is not a strict vMAJOR.MINOR.PATCH release tag`)

  const archive = join(directory, VSCODE_EXTENSION_PACKAGE)
  const checksums = join(directory, CHECKSUMS)
  await boundaries.download(tag, CHECKSUMS, checksums)
  await boundaries.download(tag, VSCODE_EXTENSION_PACKAGE, archive)
  const digest = new Bun.CryptoHasher("sha256").update(readFileSync(archive)).digest("hex")
  if (!readFileSync(checksums, "utf8").split("\n").includes(`${digest}  ${VSCODE_EXTENSION_PACKAGE}`)) {
    throw new Error(`${VSCODE_EXTENSION_PACKAGE} of ${tag} holds the digest ${digest}, which its ${CHECKSUMS} does not state`)
  }

  boundaries.run(["bun", "run", "scripts/e2e-bootstrap.ts", "--expect", version])
  boundaries.run(["bunx", "@vscode/vsce", "publish", "--oidc", "--skip-duplicate", "--packagePath", archive])

  let last = ""
  for (let poll = 0; poll < SERVED_POLLS; poll += 1) {
    if (poll > 0) await boundaries.wait(SERVED_POLL_MS)
    try {
      const served = await boundaries.servedVersions()
      if (served.includes(version)) return
      last = `it serves ${served.join(", ") || "no version"}`
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
  }
  throw new Error(`the Marketplace accepted ${version} but did not serve it within ${SERVED_POLL_MS * SERVED_POLLS / 60_000} minutes: ${last}`)
}

const GalleryAnswer = Schema.Struct({
  results: Schema.Array(Schema.Struct({
    extensions: Schema.Array(Schema.Struct({ versions: Schema.Array(Schema.Struct({ version: Schema.String })) })),
  })),
})

/** The versions that the public gallery query answers for this extension. */
export async function servedVersions(fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<readonly string[]> {
  const response = await fetchImpl("https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery", {
    method: "POST",
    headers: { Accept: "application/json;api-version=7.2-preview.1", "Content-Type": "application/json" },
    // Filter 7 is the full extension name. Flags 33 are every version (1) that passed verification (32).
    body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: `${manifest.publisher}.${manifest.name}` }] }], flags: 33 }),
    signal: AbortSignal.timeout(SERVED_POLL_MS),
  })
  if (!response.ok) throw new Error(`the Marketplace query answered HTTP ${response.status}`)
  const { results } = Schema.decodeUnknownSync(GalleryAnswer)(await response.json())
  return results.flatMap(({ extensions }) => extensions.flatMap(({ versions }) => versions.map(({ version }) => version)))
}

/** Obtains the credential as `vsce publish --oidc` does, and drops it. vsce has no command for this. */
async function checkCredential(): Promise<void> {
  const oidc: { getOIDCCredential: (publisher: string) => Promise<string> } = createRequire(import.meta.url)("@vscode/vsce/out/oidc.js")
  await oidc.getOIDCCredential(manifest.publisher)
}

if (import.meta.main) {
  const [tag] = process.argv.slice(2)
  if (tag === undefined) {
    await checkCredential()
    console.log(`marketplace: obtained a credential for ${manifest.publisher}; nothing was uploaded`)
  } else {
    const directory = mkdtempSync(join(tmpdir(), "flywheel-marketplace-"))
    try {
      await publishRelease(tag, directory, {
        download: downloadReleaseAsset,
        run: (command) => {
          const result = Bun.spawnSync([...command], { cwd: ROOT, stdout: "inherit", stderr: "inherit", windowsHide: true })
          if (result.exitCode !== 0) throw new Error(`\`${command.join(" ")}\` failed`)
        },
        servedVersions,
        wait: (milliseconds) => Bun.sleep(milliseconds),
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
    console.log(`marketplace: the Marketplace serves ${manifest.publisher}.${manifest.name} ${tag}`)
  }
}
