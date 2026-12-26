import { runToEnd } from "./staged-account.js"

/** Runs one `agent-browser` command in the session of this name. The caller closes the session. */
export const browser = (session: string, args: readonly string[], stdin?: string) => runToEnd(["agent-browser", "--session", `flywheel-website-${session}`, ...args], { stdin })
