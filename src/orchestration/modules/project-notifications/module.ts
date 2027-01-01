import { Effect, Schema } from "effect"
import { DESKTOP_ONLY_CONTROL as desktopOnly, NOTIFICATIONS_COMMAND, NOTIFICATIONS_COMMAND_NAME, NOTIFICATIONS_SURFACE, projectNotificationsProtocol } from "../../../protocol/modules/project-notifications.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { createProjectNotificationsProtocol } from "./protocol.js"
import { createProjectNotificationsService, projectNotificationsService } from "./service.js"
import { recoverNotificationStore } from "./recovery.js"

// Compatibility: last written by v0.1.7.
const terminalNotifications = Schema.Struct({
  [desktopOnly.key]: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(desktopOnly.defaultValue)), Schema.annotate({ description: desktopOnly.description })),
}).pipe(Schema.withDecodingDefaultType(Effect.succeed({ [desktopOnly.key]: desktopOnly.defaultValue })))

/** Durable project notifications (ARCH-SUBSTRATE-041, ARCH-STRUCTURE-034): the journal every producer's
 *  episode lands in through the notify seam, the workspace domain both
 *  clients fold, the `/notifications` command, and the desktop paging row. */
export const projectNotificationsModule = {
  id: "project-notifications",
  host: "control",
  dependencies: [],
  service: { handle: projectNotificationsService, create: createProjectNotificationsService },
  protocol: moduleProtocol({ contract: projectNotificationsProtocol, create: createProjectNotificationsProtocol }),
  facts: { prefixes: ["project.notification."] },
  workspaceMigrations: [{
    phase: "startup-recovery",
    order: 100,
    label: "project notification history",
    requiresExclusiveOwner: true,
    run: ({ dbFile }) => { recoverNotificationStore(dbFile) },
  }],
  contributions: [
    { domain: "config", id: desktopOnly.section, value: {
      key: desktopOnly.section, schema: terminalNotifications, owner: "Terminal notifications",
      applications: [{ mode: "live", path: [] }], protocolExposure: "ui-safe", machineOnly: true,
    } },
    { domain: "settings", id: "terminal-desktop-only", value: desktopOnly },
    { domain: "commands", id: NOTIFICATIONS_COMMAND, value: {
      id: NOTIFICATIONS_COMMAND,
      title: NOTIFICATIONS_COMMAND_NAME,
      description: "Read notices about this project",
      aliases: [],
      menu: { group: "top", rank: 60 },
      opens: NOTIFICATIONS_SURFACE,
    } },
    { domain: "settings", id: "project-notifications", value: { control: "binary", topic: "Appearance & notifications", heading: "Notifications", shortcutRank: 240, label: "Notifications", description: "Show notices about this project and keep them after a restart." } },
    { domain: "settings", id: "project-notifications-desktop", value: { control: "config-boolean", setting: "notificationsDesktop", topic: "Appearance & notifications", heading: "Notifications", label: "Desktop notifications", description: "Notify you on the desktop when a session asks a question or stops.", host: "browser" } },
  ],
  observers: [{
    seam: "notify",
    observer: (episode, modules) => modules.get(projectNotificationsService)?.sink.apply(episode),
  }],
} as const satisfies FirstPartyModule
