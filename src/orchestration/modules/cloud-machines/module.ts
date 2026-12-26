import { serveLaneFor } from "../../../infra/platform/cli-subprocess.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { createCloudMachinesAccountService } from "./account-service.js"
import { cloudMachinesConfigSection } from "./config.js"

/** Cloud machines for a project's agents in the person's own AWS account. On by default, and inactive until a person
 *  sets up a project (PI-CLOUD-001, PI-CLOUD-002). */
export const cloudMachinesModule = {
  id: "cloud-machines", dependencies: [],
  host: "account",
  contributions: [
    {
      domain: "accountServices", id: "cloud-machines", value: {
        // The service reads the choices at each use, so a changed choice never cuts an upload.
        configuration: () => null,
        create: (options) => createCloudMachinesAccountService({
          userDataRoot: options.userDataRoot, lane: serveLaneFor(process.execPath), config: options.configOwner, launcher: options.launcher.scope,
        }),
      },
    },
    { domain: "config", id: cloudMachinesConfigSection.key, value: cloudMachinesConfigSection },
    { domain: "settings", id: "cloud-machines", value: { control: "binary", topic: "Agents & workflows", shortcutRank: 195, label: "Cloud machines", description: "Allow agents to run on machines in your AWS account" } },
  ],
} as const satisfies FirstPartyModule
