import type { Accessor } from "solid-js"
import { createMemo, createSignal } from "solid-js"
import type { ModuleComposerStatus } from "../../../protocol/protocol-module.js"
import { agentsHeader } from "../../../protocol/client/work/background-index.js"
import type { UpdateStatusView } from "../../../protocol/runtime/update-protocol-types.js"
import type { ShellSignals } from "../state/shell-state.js"
import type { ComposerBorderLayout, ComposerBorderUpdate } from "../../components/composer/frame/composer-border-layout.js"
import { computeComposerBorderLayout } from "../../components/composer/frame/composer-border-layout.js"
import type { Keymap } from "../../terminal/keymap/keymap.js"
import { primaryKeyHints, shouldShowGlobalHints } from "../../components/composer/frame/key-hint-row-state.js"

export interface ComposerBorderLayoutDeps {
  signals: ShellSignals
  terminalWidth: Accessor<number>
  composerStatus?: Accessor<readonly ModuleComposerStatus[]>
  hasModuleAgentRows?: Accessor<boolean>
  /** The effective chord for a command. The border reads it inside its memo,
   *  so a [keybindings] change that publishes later reaches every hint. */
  chordFor: Keymap["chordFor"]
  /** True while the foreground session offers Resume. */
  resumeOffered: Accessor<boolean>
  /** How many tabs the terminal has, over every project. */
  openTabs: Accessor<number>
  /** How many listed chats of every project need the person, without the one
   *  in front: they wait on a question or stopped unread (PI-INTERACTION-184). */
  needsYouCount: Accessor<number>
}

export interface UpdateBorderStatus extends ComposerBorderUpdate {
  readonly identity: string
}

export interface DismissibleUpdateStatus {
  readonly current: Accessor<UpdateBorderStatus | undefined>
  readonly dismiss: () => void
}

export interface ComposerBorderLayoutController {
  readonly layout: Accessor<ComposerBorderLayout>
  readonly dismissUpdate: () => void
}

export function updateBorderStatus(view: UpdateStatusView | undefined): UpdateBorderStatus | undefined {
  const status = view?.status
  if (status?.kind === "installed") {
    return {
      identity: `installed:${status.version}`,
      label: "✓ Update installed · Restart to update ×",
      tone: "success",
    }
  }
  if (status?.kind !== "available") return undefined

  const label = status.blocking === "auto-install-off"
    ? "updates disabled ×"
    : status.blocking === "platform"
      ? "reinstall to update ×"
      : "run flywheel update ×"
  return { identity: `available:${status.version}:${status.blocking}`, label, tone: "error" }
}

export function createDismissibleUpdateStatus(update: Accessor<UpdateStatusView | undefined>): DismissibleUpdateStatus {
  const [dismissedIdentity, setDismissedIdentity] = createSignal<string>()
  const status = createMemo(() => updateBorderStatus(update()))
  const current = createMemo(() => {
    const candidate = status()
    return candidate?.identity === dismissedIdentity() ? undefined : candidate
  })
  return {
    current,
    dismiss: () => {
      const candidate = status()
      if (candidate) setDismissedIdentity(candidate.identity)
    },
  }
}

export function createComposerBorderLayout(deps: ComposerBorderLayoutDeps): ComposerBorderLayoutController {
  const { signals } = deps
  const updateStatus = createDismissibleUpdateStatus(signals.updateStatus)
  const layout = createMemo(() => computeComposerBorderLayout({
    terminalWidth: deps.terminalWidth(),
    agents: signals.agentsHeader() ?? (deps.hasModuleAgentRows?.() ? agentsHeader(undefined, undefined, true) : undefined),
    runningCommands: signals.runningCommands(),
    unreadWatchLines: signals.outputTranscript().unreadWatch?.()?.newLines ?? 0,
    modelLabel: signals.activeModelLabel(),
    update: updateStatus.current(),
    composerStatus: deps.composerStatus?.() ?? [],
    needsYouCount: deps.needsYouCount(),
    primaryHints: primaryKeyHints({
      hasPendingQuestion: signals.pendingQuestion() !== undefined,
    }),
    showGlobalHints: shouldShowGlobalHints({
      hasPendingQuestion: signals.pendingQuestion() !== undefined,
    }),
    activeSessionCount: deps.openTabs(),
    sessionsHint: { key: deps.chordFor("sessions"), label: "sessions" },
    resumeHint: deps.resumeOffered() ? { key: deps.chordFor("resume"), label: "resume" } : undefined,
    newHint: { key: deps.chordFor("new"), label: "new" },
    closeHint: { key: deps.chordFor("tab.close"), label: "close tab" },
    switchHint: { key: deps.chordFor("tab.next"), label: "switch" },
  }))
  return { layout, dismissUpdate: updateStatus.dismiss }
}
