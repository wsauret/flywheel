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
/** The programs that Flywheel bounds in a shell, and what the setup script of a common project expects to find. */
const PACKAGES = "bubblewrap build-essential ca-certificates curl fd-find file git hostname jq less pkg-config procps python3 python3-venv ripgrep s6 sudo unzip xz-utils zip"

/** The provider starts a machine without the right to gain privileges, so its `sudo` works only for root. The first
 *  process of a machine is root's: it runs what this `sudo` asks for, and the tool host as an ordinary user. */
const SUDO = `#!/bin/bash
[ -S /run/sudo.sock ] && [ "$EUID" != 0 ] || exec /usr/bin/sudo "$@"
mapfile -d '' -t variables < <(env -0)
exec s6-sudo /run/sudo.sock -C "$PWD" "\${variables[@]}" /usr/bin/sudo "$@"
`
/** The tool host ends with 75 to be started again, from the build that replaced it. */
const START = `#!/bin/bash
s6-ipcserver -a 0666 /run/sudo.sock s6-sudod env -i &
while :; do
  setpriv --reuid=agent --regid=agent --init-groups ${RUNTIME} "$(readlink -f ${HOME}/builds/current)/main.js" --port=${MACHINE_PORT}
  code=$?
  [ "$code" = 75 ] || exit "$code"
done
`

/** Makes the archive from which the provider builds the image of a project (PI-CLOUD-002). It holds the captured directory
 *  with its whole history, and no remote, no credential, no ignored file, and no state of Flywheel (PI-CLOUD-023). The
 *  caller disposes of it after the upload, and never brings a project with submodules, whose content the archive lacks.
 *  @throws {Error} For a project that is too large for an archive. */
export async function createImageArchive({ landings, capture, bundle }: { readonly landings: Pick<WorkLandings, "packInto">; readonly capture: Capture; readonly bundle: ToolHostBundle }): Promise<ImageArchive> {
  const folder = await createProcessTemporaryDirectory("fw-machine-image")
  const dispose = (): Promise<void> => removeProcessTemporaryDirectory(folder)
  try {
    const packs = join(folder, "packs")
    await mkdir(packs)
    await landings.packInto(packs, capture.directory, capture.commit)
    const workTree = createMachinePaths([capture.directory]).toMachine(capture.directory)
    const files = startFilesOf(capture, { workTree, runsSetup: true })
    const archive = join(folder, "image.zip")
    await writeZipFile(archive, [
      { name: "Dockerfile", content: new Blob([dockerfile(bundle, workTree)]) },
      { name: "sudo", content: new Blob([SUDO]) },
      { name: "start", content: new Blob([START]) },
      { name: "tool-host.tgz", content: Bun.file(bundle.path) },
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

/** Names how this build of Flywheel makes a machine of any project. */
export const recipeOf = (bundle: Pick<ToolHostBundle, "digest" | "runtime">): string =>
  createHash("sha256").update(JSON.stringify([dockerfile(bundle, "/"), SUDO, START])).digest("hex")

/** Every directory above a path, and the path. */
const pathAndParents = (path: string): string[] => path === "/" ? ["/"] : [...pathAndParents(posix.dirname(path)), path]

function dockerfile({ digest, runtime }: Pick<ToolHostBundle, "digest" | "runtime">, workTree: string): string {
  const checksum = RUNTIME_CHECKSUMS.get(runtime)
  if (checksum === undefined) throw new Error(`This build of Flywheel knows no checksum of Bun ${runtime} for cloud machines.`)
  const build = `${HOME}/builds/${digest}`
  const run = (script: string, ...args: readonly string[]): string => `RUN ${JSON.stringify(["bash", "-euc", script, "bash", ...args])}`
  // Commands and the setup script run as an ordinary user, as they do on a person's computer: tests that expect a refused
  // file access fail for root. That user can become root for a package, as in the hosted CI of most projects. It owns the
  // folders above the project, so that another work tree of the project and the files of its home have a place there.
  return `FROM public.ecr.aws/docker/library/debian:trixie-slim
ENV LANG=C.UTF-8 HOME=/home/agent USER=agent SHELL=/bin/bash
${run(`apt-get update && apt-get install -y --no-install-recommends ${PACKAGES} && rm -rf /var/lib/apt/lists/* && ln -s "$(command -v fdfind)" /usr/local/bin/fd`)}
${run(`useradd --create-home --shell /bin/bash agent && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent && for folder; do mkdir -p "$folder" && chown agent:agent "$folder"; done`, HOME, `${HOME}/builds`, build, ...pathAndParents(workTree))}
${run("git config --system safe.directory '*' && git config --system user.name agent && git config --system user.email agent@localhost")}
COPY sudo start /usr/local/bin/
${run(`cd /usr/local/bin && chmod 755 sudo start && mv start ${HOME}/`)}
USER agent
${run(`curl -fsSL --retry 3 "$1" -o /tmp/runtime.zip && echo "$2  /tmp/runtime.zip" | sha256sum --check --quiet && unzip -qj /tmp/runtime.zip '*/bun' -d /tmp/runtime && install /tmp/runtime/bun ${RUNTIME} && rm -r /tmp/runtime /tmp/runtime.zip`, `https://github.com/oven-sh/bun/releases/download/bun-v${runtime}/bun-linux-aarch64.zip`, checksum)}
COPY --chown=agent:agent tool-host.tgz /tmp/
${run(`tar -xzf /tmp/tool-host.tgz -C ${build} && rm /tmp/tool-host.tgz && ln -s ${build} ${HOME}/builds/current`)}
COPY --chown=agent:agent ${PROJECT} ${HOME}/${PROJECT}
${run(`${RUNTIME} ${build}/main.js --install=${HOME}/${PROJECT} && rm -r ${HOME}/${PROJECT}`)}
WORKDIR /home/agent
EXPOSE ${MACHINE_PORT}
USER root
CMD ["${HOME}/start"]
`
}