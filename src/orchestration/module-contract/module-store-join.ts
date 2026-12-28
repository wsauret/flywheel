import type { ProjectStateDir } from "../../infra/platform/files/project-state-directory.js"
import type { InFlightPayload } from "../../infra/substrate/store/event-store-types.js"

/** One in-flight cell of the store that joins. */
export interface JoiningCell {
  readonly sessionId: string
  readonly kind: string
  readonly was: InFlightPayload
  /** The cell as the project has it now. Absent when the project has another version of it, or none. */
  readonly is?: InFlightPayload
}

/** What a module keeps beside its facts that must follow a session into the store of another project folder
 *  (ARCH-DIRECTORIES-041). The kernel brings the histories and the session folders. */
export interface ModuleStoreJoin {
  /** The folder of the module's files, in a data folder. A cut move leaves it to a join that follows. */
  readonly folder: string
  /** The in-flight kinds whose cells name the project. */
  readonly kinds: readonly string[]
  /** The cell as the project `addressName` would have written it. A form that this release does not know stays as it is.
   *  The same cell gives the same answer each time, because a cut join runs again. */
  adopt(cell: Omit<JoiningCell, "is">, addressName: string): InFlightPayload
  /** Brings the module's files from the data folder `from` into `into`, and overwrites nothing there. What it
   *  does not bring stays in `from`: a file of which `into` has another version, what a link leads to, and `tracked`,
   *  the files that Git tracks there, as POSIX paths below `from`. The cells are durable already. A cut run is repeated
   *  with the same cells. */
  bring(join: { readonly from: ProjectStateDir; readonly into: ProjectStateDir; readonly cells: readonly JoiningCell[]; readonly tracked: ReadonlySet<string> }): void
}
