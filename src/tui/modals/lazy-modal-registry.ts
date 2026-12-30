import { KERNEL_COMMAND_NAMES } from "../../protocol/commands/command-names.js"
import { settingCatalogRow } from "../../protocol/settings/setting-catalog.js"
import { createLazyTuiView } from "../components/lazy-tui-view.js"

export const LazyAuthModal = createLazyTuiView(KERNEL_COMMAND_NAMES.auth, async () => (await import("./auth/auth-modal.js")).AuthModal)
export const LazyBackgroundModal = createLazyTuiView(KERNEL_COMMAND_NAMES.bg, async () => (await import("./background-modal.js")).BackgroundModal)
export const LazyCommandPalette = createLazyTuiView(KERNEL_COMMAND_NAMES.help, async () => (await import("./command-palette.js")).CommandPalette)
export const LazyModalHelp = createLazyTuiView(KERNEL_COMMAND_NAMES.shortcuts, async () => (await import("../components/modal/help/modal-help.js")).ModalHelp)
export const LazyModelModal = createLazyTuiView(KERNEL_COMMAND_NAMES.model, async () => (await import("./model/model-modal.js")).ModelModal)
export const LazyProfileModal = createLazyTuiView(KERNEL_COMMAND_NAMES.profile, async () => (await import("./auth/profile-modal.js")).ProfileModal)
export const LazyProjectsModal = createLazyTuiView(KERNEL_COMMAND_NAMES.projects, async () => (await import("./projects/projects-modal.js")).ProjectsModal)
export const LazySettingsModal = createLazyTuiView(KERNEL_COMMAND_NAMES.settings, async () => (await import("./settings/settings-modal.js")).SettingsModal)
export const LazyStatusModal = createLazyTuiView(KERNEL_COMMAND_NAMES.status, async () => (await import("./status-modal.js")).StatusModal)
export const LazyThemeModal = createLazyTuiView(settingCatalogRow("theme").label, async () => (await import("./theme-modal.js")).ThemeModal)

/** The kernel modal controller modules, each imported on its modal's first
 *  open, so startup evaluates none of them. */
export const kernelModalControllers = {
  auth: () => import("../hooks/overlays/modals/auth/use-auth-modal.js"),
  background: () => import("../hooks/overlays/modals/use-background-modal.js"),
  doctor: () => import("../hooks/overlays/modals/use-doctor-modal.js"),
  commands: () => import("../hooks/overlays/modals/use-command-palette.js"),
  header: () => import("../hooks/overlays/modals/header-editor.js"),
  help: () => import("../hooks/overlays/modals/use-help-modal.js"),
  model: () => import("../hooks/overlays/modals/model/use-model-modal.js"),
  profile: () => import("../hooks/overlays/modals/profile/use-profile-modal.js"),
  projects: () => import("../hooks/overlays/modals/projects/use-projects-modal.js"),
  // The list draws beside the chat with its first frame, so its view loads with it.
  sessions: async () => {
    const [controller, column, reading, resting] = await Promise.all([
      import("../hooks/overlays/modals/session/use-session-modal.js"), import("./session-picker/session-list-column.js"),
      import("./session-picker/session-reading-pane.js"), import("./session-picker/create-resting-row.js"),
    ])
    return { ...controller, ...column, ...reading, ...resting }
  },
  settings: () => import("../hooks/overlays/modals/settings/use-settings-modal.js"),
  status: () => import("../hooks/overlays/modals/use-status-modal.js"),
  theme: () => import("../hooks/overlays/modals/use-theme-modal.js"),
}
