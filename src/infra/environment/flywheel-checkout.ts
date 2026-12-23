import * as fs from "node:fs"
import * as path from "node:path"
import { errnoCode } from "../platform/files/system-error.js"

/** The package name a Flywheel checkout declares. */
const CHECKOUT_PACKAGE_NAME = "flywheel-tui"

/** What the package file of `root` proves: `flywheel` when it is a checkout
 *  of Flywheel's own source, `other` when it names another package or does
 *  not exist, and `unreadable` when it exists and cannot be read, as during
 *  a merge conflict. Each caller decides which way `unreadable` is safe. */
export function checkoutKind(root: string): "flywheel" | "other" | "unreadable" {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
    return typeof parsed === "object" && parsed !== null && "name" in parsed && parsed.name === CHECKOUT_PACKAGE_NAME ? "flywheel" : "other"
  } catch (error) {
    return errnoCode(error) === "ENOENT" ? "other" : "unreadable"
  }
}
