import path from "node:path"
import type { RunContext } from "./run-context.js"

// Adapted from opencode `packages/core/src/codemode/path.ts` at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT,
// THIRD-PARTY-NOTICES.md). `posix` and `win32` point back at their module, which a global cannot hold, so each becomes a
// copy of its own functions. The guest's own working directory is not the agent's, so `resolve` and `relative` start
// from the script's execution directory, also in the platform's own flavour. The other flavour cannot read that directory
// as absolute, so it starts from its own root.
const flavor = (module: typeof path, cwd: string) => {
  const directory = module.sep === path.sep ? cwd : module.sep
  const { posix: _posix, win32: _win32, ...functions } = module
  return {
    ...functions,
    resolve: (...parts: string[]) => module.resolve(directory, ...parts),
    relative: (from: string, to: string) => module.relative(module.resolve(directory, from), module.resolve(directory, to)),
  }
}

/** The path module of the host's platform, which a script gets only through an import. */
export const pathModule = ({ cwd }: RunContext) => ({
  ...flavor(path, cwd),
  posix: flavor(path.posix, cwd),
  win32: flavor(path.win32, cwd),
})
