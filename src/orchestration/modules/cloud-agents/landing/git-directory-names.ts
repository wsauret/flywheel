import { createHash } from "node:crypto"

/** The folder names of the private Git directories of a project. */

const JOINED = ".joined-"

/** The private Git directory of the work tree that `name` names. */
export const gitDirectoryName = (name: string): string => `${createHash("sha256").update(name).digest("hex").slice(0, 16)}.git`

/** One that came with a second store of the project for the same work tree, until its owner takes it in. */
export const joinedDirectoryName = (own: string, number: number): string => `${own}${JOINED}${number}`

/** The private Git directory that an entry of their folder is, or that it joined. Undefined for one that is not whole. */
export const ownDirectoryName = (entry: string): string | undefined => /^([0-9a-f]{16}\.git)(?:\.joined-\d+)?$/.exec(entry)?.[1]
