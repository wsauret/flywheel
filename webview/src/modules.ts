import { subscriptionUsageWeb } from "./modules/subscription-usage/index.js"
import { catchUpWeb } from "./modules/catch-up/index.js"
import { cloudAgentsWeb } from "./modules/cloud-agents/index.js"
import { contextViewWeb } from "./modules/context-view/index.js"
import { definitionOverridesWeb } from "./modules/definition-overrides/index.js"
import { experimentsWeb } from "./modules/experiments/index.js"
import { mcpWeb } from "./modules/mcp/index.js"
import { projectNotificationsWeb } from "./modules/project-notifications/index.js"
import { reviewWeb } from "./modules/review/index.js"
import { remoteWeb } from "./modules/remote/index.js"
import { sideQuestionWeb } from "./modules/side-question/index.js"
import { triggersWeb } from "./modules/triggers/index.js"
import type { WebModule } from "./web-module.js"
import { workflowsWeb } from "./modules/workflows/index.js"
import { bugReportsWeb } from "./modules/bug-reports/index.js"
import { reclaimStorageWeb } from "./modules/reclaim-storage/index.js"

/** The web client's module registry. The app renders strips and resolves
 *  surfaces from this list alone, so a module's web presence is its home under
 *  `modules/<id>/` plus this one line. */
export const WEB_MODULES = [bugReportsWeb, catchUpWeb, contextViewWeb, definitionOverridesWeb, experimentsWeb, mcpWeb, projectNotificationsWeb, subscriptionUsageWeb, remoteWeb, reviewWeb, sideQuestionWeb, reclaimStorageWeb, triggersWeb, workflowsWeb, cloudAgentsWeb] as const satisfies readonly WebModule[]
