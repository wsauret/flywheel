
import { join } from "node:path"
import { tmpdir } from "node:os"
import { errorDetail, errorMessage } from "../../infra/diagnostics/error-message.js"
import { Log } from "../../infra/diagnostics/log.js"
import type { OwnedCommandRunner } from "../../infra/owned-command.js"
import { windowsClipboard } from "../../infra/platform/windows/clipboard.js"
import type { DaemonizingCommandOptions } from "../../infra/supervision/persistent/daemonizing-command.js"

const log = Log.create({ service: "clipboard" })

/** Long enough for a clipboard tool that waits on a display server, short
 *  enough that a wedged one never holds the render thread's promise. */
const CLIPBOARD_LEASE_MS = 5_000

async function deleteClipboardTempFile(path: string, source: string): Promise<void> {
  try {
    await Bun.file(path).delete()
  } catch (err) {
    log.debug("clipboard temp file delete failed", { path, source, error: errorMessage(err), errorDetail: errorDetail(err) })
  }
}

/** Where a copy is known to be. `requested` means that the terminal program was
 *  asked to take the text, which it can refuse without an answer. */
export type CopyOutcome = "clipboard" | "tmux" | "requested" | "nothing"

interface CopyNotice {
  readonly message: string
  readonly variant: "info" | "warning"
}

/** The notice of a copy, in the one set of words that every caller shows
 *  (PI-INTERACTION-244). `subject` names what was copied without an article,
 *  such as "code". */
export function copyNotice(outcome: CopyOutcome, subject?: string): CopyNotice {
  const copied = subject === undefined ? "Copied" : `${subject.charAt(0).toUpperCase()}${subject.slice(1)} copied`
  switch (outcome) {
    case "clipboard": return { message: `${copied} to clipboard`, variant: "info" }
    case "tmux": return { message: `${copied} to the tmux buffer`, variant: "info" }
    case "requested": return { message: `Asked the terminal to copy the ${subject ?? "text"}`, variant: "info" }
    case "nothing": return { message: "Nothing was copied", variant: "warning" }
  }
}

/** Runs one copy command and answers its exit code, or undefined when it did
 *  not end within its time. */
type CopyCommandRunner = (argv: readonly string[], options: { readonly stdin: string; readonly timeoutMs: number }) => Promise<number | null | undefined>

/** One copy shape for every command: run it with the text on its standard
 *  input, and answer whether it took the text. */
function pipeCopy(run: CopyCommandRunner, argv: readonly string[]): (text: string) => Promise<boolean> {
  return async (text) => {
    try {
      const exitCode = await run(argv, { stdin: text, timeoutMs: CLIPBOARD_LEASE_MS })
      if (exitCode === 0) return true
      log.info("clipboard command failed", { command: argv[0], exitCode, timedOut: exitCode === undefined })
    } catch (err) {
      log.info("clipboard command failed", { command: argv[0], error: errorMessage(err), errorDetail: errorDetail(err) })
    }
    return false
  }
}

/** One part of a sequence for GNU screen, which drops a control string that is
 *  longer than its buffer. Screen 4.0 takes 250 bytes and drops 256. */
const SCREEN_PART = /[^]{1,76}/g

/** Asks the terminal program to take the text (OSC 52). tmux and GNU screen
 *  hand a sequence to the terminal only inside a control string of their own
 *  form. False when standard output is no terminal. */
function writeOsc52(text: string): boolean {
  if (!process.stdout.isTTY) return false
  const osc52 = `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`
  if (process.env.TMUX) process.stdout.write(`\x1bPtmux;\x1b${osc52}\x1b\\`)
  else if (process.env.STY) process.stdout.write(osc52.replace(SCREEN_PART, "\x1bP$&\x1b\\"))
  else process.stdout.write(osc52)
  return true
}

interface ClipboardImage {
  readonly mediaType: string
  readonly data: string
}

export interface Clipboard {
  /** Copies by every way that this terminal has, and answers the surest place
   *  that took the text. Never rejects: a way that fails is logged. */
  copy(text: string): Promise<CopyOutcome>
  readImage(): Promise<ClipboardImage | null>
}

/** The platform's clipboard tools, resolved once per instance. The platform and
 *  its tools are fixed for the process, so the resolution is memoized; both
 *  command runners are injected, because the clipboard holds no launch authority
 *  of its own. */
export function createClipboard(
  run: OwnedCommandRunner,
  runDaemonizing: (command: readonly string[], options: DaemonizingCommandOptions) => Promise<number | undefined>,
): Clipboard {
  let copyMethod: ((text: string) => Promise<boolean>) | undefined
  let imageReadMethod: (() => Promise<ClipboardImage | null>) | undefined

  const runOwned: CopyCommandRunner = async (argv, options) => {
    const { exitCode, timedOut } = await run(argv, options)
    return timedOut ? undefined : exitCode
  }

  // With -w, tmux also hands the text to the terminal's clipboard itself. Its
  // default settings refuse that to an escape sequence. A tmux before 3.2 does
  // not know -w and fails.
  const loadTmuxBuffer = pipeCopy(runOwned, ["tmux", "load-buffer", "-w", "-"])

  const copyThroughTerminal = async (text: string): Promise<CopyOutcome> => {
    if (process.env.TMUX && Bun.which("tmux") && await loadTmuxBuffer(text)) return "tmux"
    return writeOsc52(text) ? "requested" : "nothing"
  }

  const resolveCopyMethod = (): ((text: string) => Promise<boolean>) => {
    const os = process.platform

    if (os === "darwin" && Bun.which("pbcopy")) return pipeCopy(runOwned, ["pbcopy"])

    // A Linux clipboard holds text only while the process that offers it lives.
    // Each tool leaves a process of its own for that, which an owned container
    // would end with the tool: it reports success, and the clipboard is empty.
    if (os === "linux") {
      const wayland = Boolean(process.env.WAYLAND_DISPLAY)
      if (wayland && Bun.which("wl-copy")) return pipeCopy(runDaemonizing, ["wl-copy", "--type", "text/plain"])
      const tool = Bun.which("xclip") ? ["xclip", "-selection", "clipboard"] : Bun.which("xsel") ? ["xsel", "--clipboard", "--input"] : undefined
      if (tool !== undefined) {
        const copy = pipeCopy(runDaemonizing, tool)
        // Only some Wayland compositors take over the X11 clipboard, and none says so.
        return wayland ? async (text) => { await copy(text); return false } : copy
      }
    }

    // Windows has no clipboard command, so the only other way to reach it is
    // PowerShell, and that costs most of a second and a whole owned process for
    // a write the platform exposes directly.
    if (os === "win32") {
      const clipboard = windowsClipboard()
      if (clipboard) {
        return async (text) => {
          const written = await clipboard.writeText(text)
          if (!written) log.info("clipboard was held by another process for too long to take")
          return written
        }
      }
    }

    return async () => false
  }

  const resolveImageReadMethod = (): (() => Promise<ClipboardImage | null>) => {
    if (process.platform === "darwin" && Bun.which("osascript")) return readMacClipboardImage
    if (process.platform === "linux" && (Bun.which("xclip") || Bun.which("wl-paste"))) return readLinuxClipboardImage
    if (process.platform === "win32" && windowsPowerShellCommand()) return readWindowsClipboardImage
    return async () => null
  }

  const readMacClipboardImage = async (): Promise<ClipboardImage | null> => {
    const formats = [
      { clipboardClass: "PNGf", ext: "png", mediaType: "image/png" },
      { clipboardClass: "JPEG", ext: "jpg", mediaType: "image/jpeg" },
      { clipboardClass: "TIFF", ext: "tiff", mediaType: "image/tiff" },
    ] as const

    for (const format of formats) {
      const path = join(tmpdir(), `flywheel-clipboard-${crypto.randomUUID()}.${format.ext}`)
      try {
        const result = await run(["osascript", "-e", clipboardImageScript(path, format.clipboardClass)], { timeoutMs: CLIPBOARD_LEASE_MS })
        if (result.exitCode !== 0) continue
        const file = Bun.file(path)
        if (!await file.exists()) continue
        const bytes = Buffer.from(await file.arrayBuffer())
        if (bytes.length === 0) continue
        if (format.mediaType !== "image/tiff") return { mediaType: format.mediaType, data: bytes.toString("base64") }

        const sharp = (await import("sharp")).default
        const png = await sharp(bytes).png().toBuffer()
        return { mediaType: "image/png", data: png.toString("base64") }
      } finally {
        await deleteClipboardTempFile(path, "mac")
      }
    }
    return null
  }

  const readLinuxClipboardImage = async (): Promise<ClipboardImage | null> => {
    const commands: Array<{ command: string[]; mediaType: string }> = []
    const mimeTypes = ["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/bmp"]
    if (Bun.which("xclip")) {
      for (const mediaType of mimeTypes) commands.push({ command: ["xclip", "-selection", "clipboard", "-t", mediaType, "-o"], mediaType })
    }
    if (Bun.which("wl-paste")) {
      for (const mediaType of mimeTypes) commands.push({ command: ["wl-paste", "--type", mediaType], mediaType })
    }

    for (const { command, mediaType } of commands) {
      // The image arrives on standard output, so the raw bytes are read rather
      // than the text view of them.
      const result = await run(command, { timeoutMs: CLIPBOARD_LEASE_MS })
      if (result.exitCode !== 0 || result.stdoutBytes.length === 0) continue
      const bytes = Buffer.from(result.stdoutBytes)
      if (mediaType !== "image/bmp") return { mediaType: mediaType === "image/jpg" ? "image/jpeg" : mediaType, data: bytes.toString("base64") }

      const sharp = (await import("sharp")).default
      const png = await sharp(bytes).png().toBuffer()
      return { mediaType: "image/png", data: png.toString("base64") }
    }
    return null
  }

  const windowsPowerShellCommand = (): string | null => {
    if (Bun.which("powershell.exe")) return "powershell.exe"
    if (Bun.which("powershell")) return "powershell"
    return null
  }

  const powerShellString = (value: string): string => {
    return `'${value.replace(/'/g, "''")}'`
  }

  const readWindowsClipboardImage = async (): Promise<ClipboardImage | null> => {
    const command = windowsPowerShellCommand()
    if (!command) return null
    const path = join(tmpdir(), `flywheel-clipboard-${crypto.randomUUID()}.png`)
    try {
      const script = [
        "Add-Type -AssemblyName System.Drawing",
        "$img = Get-Clipboard -Format Image",
        "if ($null -eq $img) { exit 1 }",
        `$img.Save(${powerShellString(path)}, [System.Drawing.Imaging.ImageFormat]::Png)`,
      ].join("; ")
      const result = await run([command, "-NonInteractive", "-NoProfile", "-Command", script], { timeoutMs: CLIPBOARD_LEASE_MS })
      if (result.exitCode !== 0) return null
      const file = Bun.file(path)
      if (!await file.exists()) return null
      const bytes = Buffer.from(await file.arrayBuffer())
      return bytes.length > 0 ? { mediaType: "image/png", data: bytes.toString("base64") } : null
    } finally {
      await deleteClipboardTempFile(path, "windows")
    }
  }

  const clipboardImageScript = (path: string, clipboardClass: string): string => {
    const escapedPath = path.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")
    return [
      `set imageData to the clipboard as «class ${clipboardClass}»`,
      `set outFile to open for access POSIX file "${escapedPath}" with write permission`,
      "set eof of outFile to 0",
      "write imageData to outFile",
      "close access outFile",
    ].join("\n")
  }

  return {
    async copy(text: string): Promise<CopyOutcome> {
      copyMethod ??= resolveCopyMethod()
      const [onClipboard, throughTerminal] = await Promise.all([copyMethod(text), copyThroughTerminal(text)])
      return onClipboard ? "clipboard" : throughTerminal
    },
    async readImage(): Promise<ClipboardImage | null> {
      imageReadMethod ??= resolveImageReadMethod()
      return imageReadMethod()
    },
  }
}
