import { Host } from "psychoscript/effect"
import type { RunContext } from "./run-context.js"

/** The key of the host global that the patched interpreter console writes to (`scripts/patch-deps.ts`). The interpreter
 *  binds only string keys, because a program can import a global by any string name. */
export const CONSOLE_LINE = Symbol.for("flywheel.consoleLine")

/** Receives each formatted console line as the program writes it. */
export const consoleLine = (run: RunContext) => Host.fn(([line]) => run.writeLog(line))
