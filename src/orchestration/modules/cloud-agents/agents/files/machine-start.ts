import type { SharedFile } from "../../aws/shared-file.js"
import type { MachineFilesStart } from "../../connection/machine.js"
import type { ImageInputs } from "../../image/refresh-rule.js"
import type { SetupDigests } from "../../landing/project-files.js"
import { startFilesOf, type StartCapture } from "../../landing/start-files.js"
import type { WorkLandings } from "../../landing/work-landings.js"

/** A larger pack goes once to the private store, from which each machine gets it. The connection of the project's computer
 *  would carry it once for each machine. */
const DIRECT_BYTES = 1024 * 1024

/** What brings the machines of one image to a captured directory. */
export interface MachineStart extends MachineFilesStart, AsyncDisposable {
  /** What the project has and the image has not, by which the refresh rule judges the image. */
  readonly difference: { readonly bytes: number; readonly commits: number }
  /** What decides whether the setup script runs again. */
  readonly setup: SetupDigests
}

/** Prepares the start of all machines that start together from one capture (ARCH-RUNTIME-105). The caller disposes of it
 *  once each of them has its files. `commit`: another state for the same checkout, which `WorkLandings.restore` made. */
export async function prepareMachineStart({ landings, capture, commit = capture.commit, image, share }: {
  readonly landings: Pick<WorkLandings, "startOf">
  readonly capture: StartCapture
  readonly commit?: string
  readonly image: ImageInputs
  readonly share: (file: Blob) => Promise<SharedFile>
}): Promise<MachineStart> {
  // The project's commit counts too, because another work tree of the project does not know the files of the image.
  const { pack, commits = Number.POSITIVE_INFINITY, setup } = await landings.startOf(capture.directory, commit, image)
  const runsSetup = image.setupScript !== setup.setupScript || image.dependencyFiles !== setup.dependencyFiles
  const shared = pack.byteLength > DIRECT_BYTES ? await share(new Blob([Uint8Array.from(pack)])) : undefined
  return {
    files: startFilesOf(capture, { workTree: capture.directory, runsSetup, commit }),
    objects: shared ? { kind: "address", address: shared.address, sha256: shared.sha256 } : { kind: "bytes", pack },
    difference: { bytes: pack.byteLength, commits }, setup,
    [Symbol.asyncDispose]: async () => { await shared?.[Symbol.asyncDispose]() },
  }
}
