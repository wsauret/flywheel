import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { fontInstallSummary, fontStatusSummary, getFontStatus, installBundledFont, type FontInstallDeps, type FontOptions } from "../../../../infra/environment/font-installer.js"
import type { ProjectServiceState } from "../projects/project-control-client.js"

/** Bind both operations to the serving account. No client chooses a file or directory. */
export function createServiceFont(options: FontOptions, deps: FontInstallDeps): Pick<ProjectServiceState, "fontStatus" | "installFont"> {
  return {
    fontStatus() {
      const status = getFontStatus(options)
      return { installed: status.installed, installable: status.installable, message: fontStatusSummary(status) }
    },
    async installFont() {
      try {
        const result = await installBundledFont(options, deps)
        return { ok: true, message: fontInstallSummary(result) }
      } catch (error) {
        return { ok: false, error: `Font install failed: ${errorMessage(error)}` }
      }
    },
  }
}
