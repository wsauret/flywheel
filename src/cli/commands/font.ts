import { errorMessage } from "../../infra/diagnostics/error-message.js";
import { usageError } from "../../infra/diagnostics/usage-error.js";
import type { AccountDirectories } from "../../infra/platform/files/directory-authorities.js";
import { ownedCommandRunner } from "../../infra/owned-command.js";
import type { LauncherScope } from "../../infra/process-supervisor.js";
import {
  fontInstallSummary,
  fontStatusSummary,
  getFontStatus,
  installBundledFont,
} from "../../infra/environment/font-installer.js";
import { updateDefinedSetting } from "../../orchestration/config/writer.js";

const USAGE = `Usage: flywheel font <command>

Commands:
  status     Show Monaspace Argon install status
  install    Install bundled Monaspace Argon fonts for this user
  dismiss    Hide the Flywheel font tip
  reset      Show the Flywheel font tip again`;

export async function runFont(args: string[], directories: AccountDirectories, launcher: LauncherScope): Promise<void> {
  const command = args[0] ?? "status";
  if (command === "help" || args.some((arg) => arg === "--help" || arg === "-h")) {
    console.log(USAGE);
    return;
  }

  switch (command) {
    case "status":
      console.log(fontStatusSummary(getFontStatus(directories)));
      break;
    case "install":
      await install(directories, launcher);
      break;
    case "dismiss":
    case "reset": {
      const dismissed = command === "dismiss";
      const write = updateDefinedSetting("fontTipDismissed", dismissed, directories);
      if (!write.ok) throw write.error;
      console.log(dismissed ? "Font tip dismissed." : "Font tip reset.");
      break;
    }
    default:
      console.error(usageError(`Unknown font command: ${command}`, "flywheel font"));
      process.exit(1);
  }
}

async function install(directories: AccountDirectories, launcher: LauncherScope): Promise<void> {
  try {
    const result = await installBundledFont(directories, { run: ownedCommandRunner(launcher) });
    console.log(fontInstallSummary(result));
    console.log(`Installed files: ${result.targetDir}`);
    for (const warning of result.warnings.slice(1)) console.log(`Warning: ${warning}`);
  } catch (err) {
    console.error(`Font install failed: ${errorMessage(err)}`);
    process.exit(1);
  }
}
