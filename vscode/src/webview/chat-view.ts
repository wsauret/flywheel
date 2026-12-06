import * as vscode from "vscode"

import type { ClientCommand, ClientSummary } from "../../../src/protocol/client/host/host-contract.js"
import { statusPage, type PageActionId } from "./status-page.js"
import { PanelMount, type MountView, type PanelContent } from "./panel-mount.js"

/** The chat panel's host.
 *
 *  The client runs inside the webview: it holds the runtime connection, the
 *  ordered intake, and every piece of session state. This class owns what
 *  the panel shows; its webview is a `PanelMount`, which pumps runtime bytes between it and the account-service
 *  socket and answers the client's requests for what only the editor can do.
 *  It keeps the summary the client publishes so the status bar can paint
 *  from it. It reconciles nothing.
 *
 *  The client's bundle is the runtime's, not the extension's. The host asks
 *  the account service where it is and mounts the page from that directory
 *  with the bundle's identity written into it. The client offers that
 *  identity at every attach. When the runtime refuses it, the client prepares
 *  the successor, saves its input, then commits the prepared page.
 *
 *  The panel is the one place that says why there is no client. Until the
 *  runtime serves one it shows a status page, installing, starting, or
 *  unavailable, and it goes from that page to the client, and back, without
 *  a window reload. */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  /** The panel lives in the secondary sidebar, beside the other agent panels,
   *  and falls back to the activity bar on VS Code older than 1.106, which has
   *  no `secondarySidebar` contribution point. Both ids are registered; the
   *  `when` clauses in the manifest decide which one is ever resolved. */
  public static readonly viewTypes = ["flywheel.chatSecondary", "flywheel.chat"] as const

  private chat: PanelMount | undefined
  /** Commands asked for while the client mounts. A person who opens the
   *  panel with a command, the first time in a window, gets that command once
   *  the client listens rather than a panel that ignored it. */
  private readonly pending: ClientCommand[] = []
  /** What the chat panel's current client last published. `show` replaces
   *  that client, so it ends the summary too. */
  private summary: ClientSummary | undefined
  private readonly summaryListeners = new Set<(summary: ClientSummary) => void>()
  private content: PanelContent

  constructor(
    private readonly onDiagnostic: (message: string) => void,
    private readonly onPageAction: (id: PageActionId) => void,
    options: { readonly content?: PanelContent } = {},
  ) {
    this.content = options.content ?? { kind: "page", page: statusPage({ kind: "starting" }) }
  }

  resolveWebviewView(view: MountView): void {
    const mount = new PanelMount(view, {
      content: () => this.content,
      onDiagnostic: this.onDiagnostic,
      onPageAction: this.onPageAction,
      onReady: () => { for (const command of this.pending.splice(0)) this.command(command) },
      onSummary: (summary) => {
        this.summary = summary
        for (const listener of this.summaryListeners) listener(summary)
      },
    })
    this.chat = mount
    view.onDidDispose(() => {
      mount.dispose()
      if (this.chat === mount) this.chat = undefined
    })
  }

  /** Puts `content` in the panel: a page at once, or a client mounted from
   *  the runtime it names. Commands held for a client go with a page. */
  show(content: PanelContent): void {
    this.content = content
    this.summary = undefined
    if (content.kind === "page") this.pending.length = 0
    this.chat?.render()
  }

  /** Mounts the client again when the account service had not named it, as
   *  after the service recovers. A client already mounted is left alone. */
  retryClient(): void {
    this.chat?.retryClient()
  }

  /** Reveals the panel, creating it if it has never been opened.
   *
   *  `WebviewView.show` only exists once VS Code has resolved the view, so a
   *  command that relied on it did nothing at all until the user had already
   *  found the panel by hand. The `<viewId>.focus` command VS Code registers for
   *  every contributed view has no such precondition. */
  async reveal(): Promise<void> {
    // Only one of the two is contributed in any given window, so the other's
    // focus command does not exist. Trying both is cheaper than duplicating the
    // manifest's version gate here.
    for (const viewType of ChatViewProvider.viewTypes) {
      try {
        await vscode.commands.executeCommand(`${viewType}.focus`)
        return
      } catch {
        continue
      }
    }
  }

  /** Asks the client to do something with its own selection. A client that
   *  is still mounting gets it once it listens; a status page has no client,
   *  and the page itself is the answer. */
  command(command: ClientCommand): void {
    if (this.content.kind !== "client") return
    if (this.chat?.ready) this.chat.post({ type: "command", command })
    else this.pending.push(command)
  }

  /** Shows the panel, then asks the client for `command`. */
  revealCommand(command: ClientCommand): void {
    void this.reveal().then(() => this.command(command))
  }

  focusComposer(): void {
    this.revealCommand({ type: "focusComposer" })
  }

  insertText(text: string): void {
    this.revealCommand({ type: "insertText", text })
  }

  /** Whether a person can see the panel now. */
  get visible(): boolean {
    return this.chat?.visible === true
  }

  /** The last summary the current client published, or undefined before its first. */
  get latestSummary(): ClientSummary | undefined {
    return this.summary
  }

  onSummary(listener: (summary: ClientSummary) => void): vscode.Disposable {
    this.summaryListeners.add(listener)
    if (this.summary) listener(this.summary)
    return { dispose: () => this.summaryListeners.delete(listener) }
  }

  dispose(): void {
    this.chat?.dispose()
    this.summaryListeners.clear()
  }
}
