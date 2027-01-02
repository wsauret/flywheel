// The module registry: every shipped module that claims no credential
// provider id. Loading it publishes the shipped catalog into the catalog
// (module-catalog.ts), which the kernel reads. Only a process entry loads it (src/cli/composition/module-registries.ts),
// so no kernel file depends on a module home.
import { publishShippedOtherModules, type FirstPartyModule } from "./module-contract/module-catalog.js"
import { askUserModule } from "./modules/ask-user.js"
import { backgroundCommandsModule } from "./modules/background-commands.js"
import { bashModule } from "./modules/bash/module.js"
import { bugReportsModule } from "./modules/bug-reports/module.js"
import { catchUpModule } from "./modules/catch-up/module.js"
import { cloudAgentsModule } from "./modules/cloud-agents/module.js"
import { codeModeModule } from "./modules/code-mode/module.js"
import { computerUseModule } from "./modules/computer-use/module.js"
import { contextViewModule } from "./modules/context-view/module.js"
import { definitionOverridesModule } from "./modules/definition-overrides.js"
import { discoveryModule } from "./modules/discovery.js"
import { experimentsModule } from "./modules/experiments.js"
import { fileToolsModule } from "./modules/file-tools.js"
import { githubStatusModule } from "./modules/github-status/module.js"
import { imageGenerationModule } from "./modules/image-generation/module.js"
import { learningModule } from "./modules/learning.js"
import { mcpModule } from "./modules/mcp/module.js"
import { papercutsModule } from "./modules/papercuts.js"
import { persistentModule } from "./modules/persistent-mode/module.js"
import { projectNotificationsModule } from "./modules/project-notifications/module.js"
import { recallModule } from "./modules/recall.js"
import { reclaimStorageModule } from "./modules/reclaim-storage/module.js"
import { remoteModule } from "./modules/remote/module.js"
import { reviewModule } from "./modules/review/module.js"
import { sideQuestionModule } from "./modules/side-question/module.js"
import { skillsModule } from "./modules/skills.js"
import { spotlightModule } from "./modules/spotlight/module.js"
import { subagentsModule } from "./modules/subagents.js"
import { triggersModule } from "./modules/triggers/module.js"
import { subscriptionUsageModule } from "./modules/subscription-usage/module.js"
import { webChatgptModule } from "./modules/web-chatgpt.js"
import { webModule } from "./modules/web.js"
import { workflowsModule } from "./modules/workflows.js"

/** Every shipped module that claims no credential provider id. The credential
 *  provider registry lists the others, so auth reads them without loading
 *  these. A source run adds the development catalog to this half through
 *  `installModuleCatalog`; nothing here names that catalog by value, so a
 *  release bundle never contains it. */
export const SHIPPED_OTHER_MODULES = [askUserModule, backgroundCommandsModule, bashModule, bugReportsModule, catchUpModule, cloudAgentsModule, codeModeModule, computerUseModule, contextViewModule, definitionOverridesModule, discoveryModule, experimentsModule, fileToolsModule, githubStatusModule, imageGenerationModule, learningModule, mcpModule, papercutsModule, persistentModule, projectNotificationsModule, recallModule, reclaimStorageModule, remoteModule, reviewModule, sideQuestionModule, skillsModule, spotlightModule, subagentsModule, subscriptionUsageModule, triggersModule, webModule, webChatgptModule, workflowsModule] as const satisfies readonly FirstPartyModule[]
publishShippedOtherModules(SHIPPED_OTHER_MODULES)
