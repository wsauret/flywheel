/**
 * Packages the universal VSIX and installs it into the local VS Code, the
 * extension counterpart of the repository's `install:local` for the binary.
 *
 * The package carries no runtime, so the installed extension serves from the
 * account's installed Flywheel, and installs the current release when there is
 * none. To exercise a checkout's runtime instead, point `flywheel.executablePath`
 * at the checkout's `bin/flywheel`.
 *
 * Usage:
 *   bun run install:local            # from vscode/
 *   bun run install:extension        # from the repository root
 */

import { packageExtension } from "./package.js"

const vsix = await packageExtension()

// `code` from PATH is the user's own VS Code; --force replaces an installed
// copy of the same version, which a local build always is.
const installed = Bun.spawnSync(["code", "--install-extension", vsix, "--force"], { stdout: "inherit", stderr: "inherit", windowsHide: true })
if (installed.exitCode !== 0) process.exit(installed.exitCode)

console.log(`\ninstalled ${vsix}. Reload VS Code windows to pick it up.`)
