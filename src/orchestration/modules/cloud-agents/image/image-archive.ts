import { createHash } from "node:crypto"
import { mkdir, readdir, rm } from "node:fs/promises"
import { join, posix } from "node:path"
import { createProcessTemporaryDirectory, removeProcessTemporaryDirectory } from "../../../../infra/process/process-temporary-directory.js"
import { startFilesOf } from "../landing/start-files.js"
import { createMachinePaths } from "../connection/machine-paths.js"
import type { ToolHostBundle } from "../connection/tool-host-bundle.js"
import { MACHINE_PORT } from "../aws/machines.js"
import { START_FILE } from "../messages/work-values.js"
import type { Capture, WorkLandings } from "../landing/work-landings.js"
import type { ImageArchive } from "./image-build.js"
import type { ImageInputs } from "./refresh-rule.js"
import { writeZipFile } from "./zip-file.js"
import pin from "./cloud-base.json" with { type: "json" }

/** The Linux arm64 image and the tool host it already contains. */
export const CLOUD_BASE: Readonly<typeof pin> = pin

/** The SHA-256 of `bun-linux-aarch64.zip` of each Bun release that a tool host can be built with. A new Bun version needs a
 *  line here, which the release's own SHASUMS256.txt states. */
export const RUNTIME_CHECKSUMS: ReadonlyMap<string, string> = new Map([
  ["1.4.4", "baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e"],
])

/** The folder of the tool host on a machine. It holds the runtime, the builds, and the files that `HostWork` keeps. */
const HOME = "/opt/flywheel"
/** Not named `bun`, because by that name Flywheel tells a source checkout from a build. The project keeps its own Bun. */
const RUNTIME = `${HOME}/flywheel-machine`
/** The folder of the archive with what the project brings. */
const PROJECT = "project"

/** Makes the archive from which the provider builds the image of a project (PI-CLOUD-002). It holds the captured directory
 *  with its whole history, and no remote, no credential, no ignored file, and no state of Flywheel (PI-CLOUD-023). The
 *  caller disposes of it after the upload, and never brings a project with submodules, whose content the archive lacks.
 *  @throws {Error} For a project that is too large for an archive or a tool host that needs a different runtime. */
export async function createImageArchive({ landings, capture, bundle, userDataRoot }: { readonly landings: Pick<WorkLandings, "packInto">; readonly capture: Capture; readonly bundle: ToolHostBundle; readonly userDataRoot: string }): Promise<ImageArchive> {
  const folder = await createProcessTemporaryDirectory("fw-machine-image")
  const dispose = (): Promise<void> => removeProcessTemporaryDirectory(folder)
  try {
    const packs = join(folder, "packs")
    await mkdir(packs)
    await landings.packInto(packs, capture.directory, capture.commit)
    const { toMachine } = createMachinePaths([capture.directory, userDataRoot])
    const workTree = toMachine(capture.directory)
    const files = startFilesOf(capture, { workTree, runsSetup: true })
    const archive = join(folder, "image.zip")
    const { content, overlay } = dockerfile(bundle, workTree, toMachine(userDataRoot))
    await writeZipFile(archive, [
      { name: "Dockerfile", content: new Blob([content]) },
      ...(overlay ? [{ name: "tool-host.tgz", content: Bun.file(bundle.path) }] : []),
      { name: `${PROJECT}/${START_FILE}`, content: new Blob([JSON.stringify(files)]) },
      // Its reverse index is of no use without a server.
      ...(await readdir(packs)).filter((name) => !name.endsWith(".rev")).map((name) => ({ name: `${PROJECT}/${name}`, content: Bun.file(join(packs, name)) })),
    ]).catch((error: unknown) => {
      throw error instanceof RangeError ? new Error("This project is over 4 GB with its Git history, which is more than a machine image can take.") : error
    })
    // The archive repeats the packs, which can be over a gigabyte.
    await rm(packs, { recursive: true })
    return { file: Bun.file(archive), inputs: imageInputsOf(capture, bundle), [Symbol.asyncDispose]: dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

/** What an image of the captured files is made from. */
export const imageInputsOf = ({ setup, commit, checkout: { head } }: Pick<Capture, "setup" | "commit" | "checkout">, bundle: Pick<ToolHostBundle, "digest" | "runtime">): ImageInputs =>
  ({ ...setup, recipe: recipeOf(bundle), commit, head })

/** Hashes the recipe with a fixed path so that changing the work tree does not change the recipe.
 *  @throws {Error} When the base runtime cannot run this tool host. */
export const recipeOf = (bundle: Pick<ToolHostBundle, "digest" | "runtime">): string =>
  createHash("sha256").update(dockerfile(bundle, "/", "/").content).digest("hex")

/** Every directory above a path, and the path. */
const pathAndParents = (path: string): string[] => path === "/" ? ["/"] : [...pathAndParents(posix.dirname(path)), path]

function dockerfile({ digest, runtime }: Pick<ToolHostBundle, "digest" | "runtime">, workTree: string, userDataRoot: string) {
  if (runtime !== CLOUD_BASE.runtime) throw new Error(`This build of Flywheel uses Bun ${runtime}, but the cloud base has Bun ${CLOUD_BASE.runtime}.`)
  const build = `${HOME}/builds/${digest}`
  const overlay = digest !== CLOUD_BASE.digest
  // The agent also needs room for sibling work trees. Pass paths as arguments, never as shell source.
  const ownership = ["bash", "-euc", `for folder; do mkdir -p "$folder" && chown agent:agent "$folder"; done`, "bash", ...pathAndParents(workTree), ...pathAndParents(userDataRoot)]
  const content = [
    `FROM ${CLOUD_BASE.image}`,
    `RUN ${JSON.stringify(ownership)}`,
    "USER agent",
    ...(overlay ? [`RUN --mount=type=bind,source=tool-host.tgz,target=/tmp/tool-host.tgz mkdir ${build} && tar -xzf /tmp/tool-host.tgz -C ${build} && ln -sfn ${build} ${HOME}/builds/current`] : []),
    `RUN --mount=type=bind,source=${PROJECT},target=${HOME}/${PROJECT} ${RUNTIME} ${build}/main.js --install=${HOME}/${PROJECT}`,
    `EXPOSE ${MACHINE_PORT}`,
    "USER root",
    `CMD ["${HOME}/start"]`,
    "",
  ].join("\n")
  return { content, overlay }
}