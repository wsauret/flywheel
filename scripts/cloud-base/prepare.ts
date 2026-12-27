/** bun run scripts/cloud-base/prepare.ts <empty-output-dir>
 * Writes only the public build context. Prints the pin inputs as key=value lines for GitHub Actions. */
import { createHash } from "node:crypto"
import { chmod, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { MACHINE_PORT } from "../../src/orchestration/modules/cloud-agents/aws/machines.js"
import { TOOL_HOST_ARCHIVE, TOOL_HOST_MANIFEST } from "../../src/orchestration/modules/cloud-agents/connection/tool-host-bundle.js"
import { RUNTIME_CHECKSUMS } from "../../src/orchestration/modules/cloud-agents/image/image-archive.js"
import { buildToolHost } from "../build-tool-host.js"
import { assertEmbeddedBunRuntimeReviewed } from "../generate-third-party-licenses.js"
import { LEGAL_PAYLOAD_FILES, stageLegalPayload } from "../legal-payload.js"

const directory = process.argv[2]
if (!directory || process.argv.length !== 3) throw new Error("Usage: bun run scripts/cloud-base/prepare.ts <empty-output-dir>")
await mkdir(directory, { recursive: true })
if ((await readdir(directory)).length) throw new Error("The cloud base output directory must be empty.")

assertEmbeddedBunRuntimeReviewed()
const checksum = RUNTIME_CHECKSUMS.get(Bun.version)
if (!checksum) throw new Error(`Missing cloud runtime checksum for Bun ${Bun.version}.`)
const { runtime, digest, sha256 } = await buildToolHost(directory)
await unlink(join(directory, TOOL_HOST_MANIFEST))
await chmod(join(directory, TOOL_HOST_ARCHIVE), 0o644)
await stageLegalPayload(join(import.meta.dir, "../.."), join(directory, "licenses"))
const dockerfile = (await readFile(join(import.meta.dir, "Dockerfile"), "utf8"))
  .replaceAll("@RUNTIME@", runtime)
  .replaceAll("@CHECKSUM@", checksum)
  .replaceAll("@BUILD@", digest)
  .replaceAll("@PORT@", String(MACHINE_PORT))
await writeFile(join(directory, "Dockerfile"), dockerfile)

const hash = createHash("sha256").update(sha256).update(dockerfile)
for (const name of LEGAL_PAYLOAD_FILES) {
  hash.update(name).update(createHash("sha256").update(await readFile(join(directory, "licenses", name))).digest())
}
console.log(`runtime=${runtime}\ndigest=${digest}\ninputs=${hash.digest("hex")}`)
