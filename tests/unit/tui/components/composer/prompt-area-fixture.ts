import { projectFilesFrom } from "../../../../helpers/project-files.js"
import type { QuestionBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import type { LocalRecall } from "../../../../../src/protocol/client/chat/chat-submissions.js"
import type { ComposerHandle, ComposerProps } from "../../../../../src/tui/components/composer/composer-types.js"
import type { DraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import type { PromptHistoryHook } from "../../../../../src/tui/components/composer/create-composer-history.js"
import type { SpinnerStatusSource } from "../../../../../src/tui/components/activity/create-spinner-status.js"

const { testRender } = await import("@opentui/solid")
const { createComponent } = await import("solid-js/web")
const { Composer } = await import("../../../../../src/tui/components/composer/composer.js")
const { QuestionInputProvider } = await import("../../../../../src/tui/shell/question/question-input.js")
const { QuestionDock } = await import("../../../../../src/tui/shell/question/question-dock.js")
const { ThemeProvider } = await import("../../../../../src/tui/context/theme.js")
const { TickPoolProvider } = await import("../../../../../src/tui/context/tick-pool-context.js")

export function createHistory(entries: readonly string[] = []): PromptHistoryHook {
  return {
    entries: () => entries,
    add: () => {},
    flush: () => Promise.resolve(),
    dispose: () => {},
  }
}

interface MountOptions {
  readonly ref?: (handle: ComposerHandle) => void
  readonly draftCache: DraftCache
  readonly foregroundId: () => string | undefined
  readonly agentState?: () => "idle" | "active"
  readonly history?: PromptHistoryHook
  readonly onRecallQueued?: ComposerProps["onRecallQueued"]
  readonly onRecallLocal?: () => LocalRecall | null
  readonly onSubmit?: ComposerProps["onSubmit"]
  readonly projectShell?: ComposerProps["projectShell"]
  readonly warn?: ComposerProps["onAttachmentWarning"]
  readonly width?: number
  readonly pendingQuestion?: () => QuestionBlock | undefined
  readonly slashCatalog?: () => ComposerProps["slashCatalog"]
  readonly dispatchableNames?: ComposerProps["dispatchableNames"]
  readonly promptPopupKeySlot?: ComposerProps["promptPopupKeySlot"]
  readonly projectFiles?: ComposerProps["projectFiles"]
  readonly height?: number
  readonly kittyKeyboard?: boolean
  readonly clipboardImage?: Promise<{ mediaType: string; data: string } | null>
  readonly spinnerSource?: SpinnerStatusSource
  /** False while the shell shows an overlay over the composer. */
  readonly captureFocus?: () => boolean
}

/** A foreground session at rest: no turn, no park, no notice. */
export function idleSpinnerSource(overrides: Partial<SpinnerStatusSource> = {}): SpinnerStatusSource {
  return {
    sessionId: () => "session-a",
    status: () => undefined,
    streamingOutputChars: () => 0,
    runningCommands: () => 0,
    agentState: () => "idle",
    waitingOnBackgroundWork: () => false,
    parentSessionId: () => undefined,
    compactionStartedAt: () => null,
    notice: () => null,
    ...overrides,
  }
}

/** Mounts the production Composer with local providers and clipboard input.
 *  The caller must destroy the returned renderer in its cleanup. */
export async function mountPrompt(options: MountOptions) {
  const clipboardImage = options.clipboardImage ?? Promise.resolve(null)
  // The prompt holds no clipboard of its own: the shell injects one, so the test
  // injects a fake with the same surface.
  const clipboard = {
    copy: async () => "clipboard" as const,
    readImage: () => clipboardImage,
  }
  return testRender(
    () => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(TickPoolProvider, {
          get children() {
            return createComponent(QuestionInputProvider, {
              get children() {
                return createComponent(Composer, {
                  ref: options.ref,
                  foregroundId: options.foregroundId,
                  clipboard,
                  agentState: options.agentState ?? (() => "idle"),
                  interruptible: () => (options.agentState?.() ?? "idle") === "active",
                  pendingQuestion: options.pendingQuestion ?? (() => undefined),
                  inChat: () => true,
                  lineWidth: () => options.width ?? 80,
                  projectShell: options.projectShell ?? (() => ({ problem: "Shell unavailable" })),
                  completableNames: () => options.slashCatalog?.().map(row => row.value.slice(1)) ?? [],
                  dispatchableNames: options.dispatchableNames ?? (() => options.slashCatalog?.().map(row => row.value.slice(1)) ?? []),
                  get slashCatalog() { return options.slashCatalog?.() ?? [] },
                  projectFiles: options.projectFiles ?? projectFilesFrom(),
                  promptPopupKeySlot: options.promptPopupKeySlot ?? { register: () => {}, input: () => false },
                  promptAttachSlot: { register: () => () => {}, capture: () => undefined },
                  spinnerSource: options.spinnerSource ?? idleSpinnerSource(),
                  promptBorderLayout: () => ({ modelLabel: "GPT-6.3 · high", update: undefined, composerStatus: [], hints: [], sessionsClickHint: null }),
                  needsYouCount: () => 0,
                  onDismissUpdate: () => {},
                  history: options.history ?? createHistory(),
                  commandFrequency: () => new Map<string, number>(),
                  onAttachmentWarning: options.warn ?? (() => {}),
                  onSubmit: options.onSubmit ?? (() => true),
                  ...(options.onRecallQueued ? { onRecallQueued: options.onRecallQueued } : {}),
                  ...(options.onRecallLocal ? { onRecallLocal: options.onRecallLocal } : {}),
                  onAnswerQuestion: async () => true,
                  onCancelQuestion: async () => true,
                  questionDock: QuestionDock,
                  draftCache: options.draftCache,
                  onOpenSessions: () => {},
                  onModuleAction: () => {},
                  onOpenModel: () => {},
                  onNew: () => {},
                  onClose: () => {},
                  onNextTab: () => {},
                  onOpenAgents: () => {},
                  onOpenBackground: () => {},
                  onResume: () => {},
                  captureFocus: options.captureFocus ?? (() => true),
                })
              },
            })
          },
        })
      },
    }),
    { width: options.width ?? 100, height: options.height ?? 8, kittyKeyboard: options.kittyKeyboard },
  )
}

// Characters typed back-to-back arm paste-burst detection, which reclassifies
// the following Enter as a pasted newline. Spacing keystrokes past the burst
// interval keeps Enter a real submit.
export async function typeAsHuman(mockInput: { pressKey: (name: string) => void }, text: string): Promise<void> {
  for (const ch of text) {
    mockInput.pressKey(ch)
    await Bun.sleep(10)
  }
}
