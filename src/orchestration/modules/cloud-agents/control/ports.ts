import type { CloudAgentsMachine } from "../../../../protocol/modules/cloud-agents.js"
import type { ImageArchive } from "../image/image-build.js"
import type { ImageInputs } from "../image/refresh-rule.js"

/** What the control of cloud agents needs from the parts that know a project's files and its machines. */

/** The project's files as a build would send them, read once. The caller disposes of it, which deletes the copy of the
 *  files that this computer made for the reading. */
export interface PreparedImage extends AsyncDisposable {
  readonly kind: "prepared"
  readonly files: number
  /** The size of the files without the project's history. */
  readonly bytes: number
  /** Whether the project has the setup script, `.agents/setup`. */
  readonly setupScript: boolean
  /** Every untracked environment file of the project, relative to its root, the allowed ones included. */
  readonly environmentFiles: readonly string[]
  /** What decides whether an image of these files fits, without the packing of an archive. */
  inputs(): Promise<ImageInputs>
  /** Packs the archive for one build, which does not need the reading any more. The caller disposes of it after the upload. */
  archive(): Promise<ImageArchive>
}

/** The project cannot have a machine image, for example because it has no Git history or has submodules. `reason` is a
 *  sentence for the person. */
interface ImageRefused {
  readonly kind: "refused"
  readonly reason: string
}

/** Reads what goes to AWS for the project, with the untracked environment files that the person allowed. It changes
 *  nothing in the project. `signal` ends the reading and the packing. */
export type PrepareImage = (projectRoot: string, allowedEnvironmentFiles: readonly string[], signal: AbortSignal) => Promise<PreparedImage | ImageRefused>

/** The machines of this computer, which the owner of their life keeps. */
export interface LiveMachines {
  /** The machines of one project, by its `address.name`, that have not ended. */
  of(addressName: string): readonly CloudAgentsMachine[]
  /** For each region, how long machines of every project on this computer ran since midnight, also those that ended, and
   *  how many run now. */
  today(): readonly { readonly region: string; readonly ranMs: number; readonly running: number }[]
  /** Hears each change of a machine until the returned function runs. */
  subscribe(listener: () => void): () => void
}
