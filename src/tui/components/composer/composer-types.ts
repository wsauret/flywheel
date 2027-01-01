import type { ModuleRowAction } from "../../../protocol/protocol-module.js"
import type { Held } from "../../../protocol/runtime/reading.js"
import type { ProjectFileEntry } from "../../../protocol/transcript/transcript-protocol-types.js"
import type { Accessor, Component } from "solid-js"
import type { ChatInput, ChatInputLike } from "../../../infra/substrate/events/chat-input.js"
import type { ProjectShell } from "../../../infra/substrate/person-shell.js"
import type { QuestionBlock } from "../../../infra/substrate/events/output-blocks.js"
import type { AgentInputAnswer } from "../../../protocol/session/question-protocol-types.js"
import type { LocalRecall, QueuedRecallAnswer } from "../../../protocol/client/chat/chat-submissions.js"
import type { DraftCache } from "./create-draft-cache.js"
import type { PromptHistoryHook } from "./create-composer-history.js"
import type { Clipboard } from "../../terminal/clipboard.js"
import type { ComposerPopupKeySlot } from "./suggestions/create-composer-popup-key-slot.js"
import type { ComposerAttachSlot } from "./attachments/create-composer-attach-slot.js"
import type { SpinnerStatusSource } from "../activity/create-spinner-status.js"
import type { CommandOption } from "../../commands/command-catalog.js"
import type { ComposerBorderLayout } from "./frame/composer-border-layout.js"
import type { QuestionDockProps } from "../../shell/question/question-dock.js"

interface QuestionAnswers {
  [question: string]: AgentInputAnswer
}

export interface ComposerHandle {
  /** Merge a pending draft with the live destination buffer, if visible, and its cache. */
  adoptDraft: DraftCache["adopt"]
  /** Write the live buffer, with its caret, into the foreground's draft. */
  persistDraft(): void
  appendInput(sessionId: string, input: ChatInputLike): void
  /** Reactive: whether an attachment still loads into a draft of any chat.
   *  An unmount before it turns false loses the attachment. */
  loadsAttachment(): boolean
  /** Reactive: whether the box holds no text, also none of a paste that still arrives. */
  isEmpty(): boolean
}

/** How the prompt treats a submission: false keeps the input, true takes it,
 *  and a pending settlement takes it at once but gets it back when `accepted`
 *  resolves false. A refusal that comes later, such as a launch the runtime
 *  refuses, then costs the person no retyping. */
export type ComposerSubmitResult = boolean | { readonly accepted: Promise<boolean> }

export type ShellPrompt = { readonly problem: string } | {
  readonly shell: ProjectShell
  readonly projectRoot: string
  readonly agentCwd: string | null
  /** Resolves with the accepting chat, or undefined to leave the draft in place. */
  readonly run: (command: string) => Promise<string | undefined>
}

/** Follows an `@` query with the project files and folders that the runtime ranks for it. An undefined query clears them. */
export type ProjectFiles = (query: Accessor<string | undefined>) => {
  readonly held: Accessor<Held<readonly ProjectFileEntry[]>>
  refresh(): Promise<void>
}

export interface ComposerProps {
  ref?: (handle: ComposerHandle) => void
  foregroundId: Accessor<string | undefined>
  agentState: Accessor<"idle" | "active">
  /** Whether Escape interrupts now (`isInterruptible`), which the placeholder names. */
  interruptible: Accessor<boolean>
  pendingQuestion: Accessor<QuestionBlock | undefined>
  inChat: Accessor<boolean>
  projectShell: Accessor<ShellPrompt>
  lineWidth: Accessor<number>
  completableNames: () => string[]
  dispatchableNames: () => string[]
  /** Full slash-command catalog for the suggestion popup; value is the dispatchable slash text. */
  slashCatalog: readonly CommandOption[]
  projectFiles: ProjectFiles
  /** Shell keyboard slot the prompt popups claim keys through while open. */
  promptPopupKeySlot: ComposerPopupKeySlot
  /** Where `/attach` hands the files it picked, once the prompt is mounted. */
  promptAttachSlot: ComposerAttachSlot
  /** The foreground session's live state that the bottom border's status line
   *  folds. The composer owns the fold, so the line stays current while an
   *  overlay covers the composer. */
  spinnerSource: SpinnerStatusSource
  promptBorderLayout: Accessor<ComposerBorderLayout>
  /** How many listed chats other than the one in front need the person.
   *  A docked question hides the border that shows it, so the dock shows it too. */
  needsYouCount: Accessor<number>
  onDismissUpdate: () => void
  history: PromptHistoryHook
  /** Account-global slash-command usage counts; ranks suggestions and ghost completion. */
  commandFrequency: Accessor<ReadonlyMap<string, number>>
  /** The TUI's clipboard, read when the user pastes an image into the prompt. */
  clipboard: Clipboard
  /** Reports a file that could not become an attachment without losing the draft. */
  onAttachmentWarning: (message: string) => void
  /** Return false to retain input that no command or session accepted. */
  onSubmit: (input: ChatInput) => ComposerSubmitResult
  /** Up on an empty prompt asks this next. The caller shows any notice. */
  onRecallQueued?: () => QueuedRecallAnswer
  /** Up on an empty prompt asks this first: a message that did not go
   *  through comes back for editing, and a message that waits for the
   *  connection stays, with the caller saying why. Either way Up ends here. */
  onRecallLocal?: () => LocalRecall | null
  onAnswerQuestion: (toolUseId: string, answers: QuestionAnswers) => Promise<boolean>
  onCancelQuestion: (toolUseId: string) => Promise<boolean>
  /** Draws a pending question in place of the input. The shell passes the
   *  question dock in, because the dock renders transcript markdown, which
   *  is drawn with the shared components and so cannot sit among them. */
  questionDock: Component<QuestionDockProps>
  draftCache: DraftCache
  onOpenSessions: () => void
  onModuleAction: (action: ModuleRowAction) => void
  onOpenModel: () => void
  onNew: () => void
  onClose: () => void
  onNextTab: () => void
  onOpenAgents: () => void
  onOpenBackground: () => void
  onRevealWatch?: () => void
  /** The border's `ctrl+r resume` hint, shown while the session admits Resume and no turn runs. */
  onResume: () => void
  captureFocus: Accessor<boolean>
}
