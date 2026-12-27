/** The paths of this machine that every execution environment answers (ARCH-RUNTIME-097). */

import { realpath } from "node:fs/promises"
import { physicalPathWithMissingTail } from "../../../../../infra/platform/files/canonical-path.js"
import { canonicalDirectory, resolveExecutionDirectoryInput } from "../../../../../infra/platform/files/directory-authorities.js"
import type { Answer, Request } from "../../messages/messages.js"

type AskedOf<Kind extends Request["kind"]> = Extract<Request, { kind: Kind }>

export const hostDirectories = {
  directory: async ({ from, requested, label }: AskedOf<"directory">): Promise<Answer<"directory">> => ({ path: canonicalDirectory(resolveExecutionDirectoryInput(from, requested), label) }),
  canonicalPath: async ({ path, missingTail }: AskedOf<"canonicalPath">): Promise<Answer<"canonicalPath">> => ({ path: missingTail ? physicalPathWithMissingTail(path) : await realpath(path) }),
}
