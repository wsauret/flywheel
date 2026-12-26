/** The part of the DevTools protocol that the editor scene needs. `agent-browser` cannot reach into a webview of
 *  VS Code, which is a target of its own. */

interface Target {
  readonly type: string
  readonly url: string
  readonly webSocketDebuggerUrl: string
}

interface Reply {
  readonly id?: number
  readonly error?: { readonly message: string }
  readonly result?: {
    /** The answer of `Page.captureScreenshot`. */
    readonly data?: string
    /** The answer of `Runtime.evaluate`. */
    readonly result?: { readonly value?: string | number | boolean }
    readonly exceptionDetails?: { readonly text: string; readonly exception?: { readonly description?: string } }
  }
}

/** Asks until the answer is there, and fails with what it waited for. */
export async function waitFor<T>(what: string, ask: () => Promise<T | undefined | false>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await ask()
    if (found !== undefined && found !== false) return found
    if (Date.now() > deadline) throw new Error(`waited ${timeoutMs / 1_000} s for ${what}`)
    await Bun.sleep(200)
  }
}

export class DevToolsPage {
  readonly #socket: WebSocket
  readonly #waiting = new Map<number, (reply: Reply) => void>()
  readonly #closed: Promise<never>
  #sent = 0

  private constructor(socket: WebSocket) {
    this.#socket = socket
    // Without this, a person who closes the window leaves the command waiting for an answer that never comes.
    this.#closed = new Promise((_, reject) => {
      socket.addEventListener("close", () => reject(new Error("the page closed")), { once: true })
    })
    this.#closed.catch(() => {})
    socket.addEventListener("message", ({ data }) => {
      const reply: Reply = JSON.parse(String(data))
      if (reply.id === undefined) return
      this.#waiting.get(reply.id)?.(reply)
      this.#waiting.delete(reply.id)
    })
  }

  static async open(port: number, what: string, matches: (target: Target) => boolean): Promise<DevToolsPage> {
    const target = await waitFor(what, async () => {
      const targets: Target[] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      return targets.find(matches)
    })
    const socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true })
      socket.addEventListener("error", () => reject(new Error(`could not connect to ${what}`)), { once: true })
    })
    return new DevToolsPage(socket)
  }

  async send(method: string, params: { readonly [name: string]: string | number | boolean | undefined } = {}): Promise<NonNullable<Reply["result"]>> {
    const id = ++this.#sent
    const answered = new Promise<Reply>((resolve) => { this.#waiting.set(id, resolve) })
    this.#socket.send(JSON.stringify({ id, method, params }))
    const { error, result = {} } = await Promise.race([answered, this.#closed])
    if (error !== undefined) throw new Error(`${method} failed: ${error.message}`)
    return result
  }

  async evaluate(expression: string): Promise<string | number | boolean | undefined> {
    const { result, exceptionDetails: failure } = await this.send("Runtime.evaluate", { expression, returnByValue: true })
    if (failure !== undefined) throw new Error(`the page refused ${expression}: ${failure.exception?.description ?? failure.text}`)
    return result?.value
  }

  async press(key: string, keyCode: number, text?: string): Promise<void> {
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: keyCode, text })
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: keyCode })
  }

  async mouse(type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number, held = false): Promise<void> {
    await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: held ? 1 : 0, clickCount: 1 })
  }

  async screenshot(): Promise<Buffer> {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" })
    if (data === undefined) throw new Error("the page gave no picture")
    return Buffer.from(data, "base64")
  }

  close(): void {
    this.#socket.close()
  }
}
