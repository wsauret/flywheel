import { Option, Schema } from "effect"
import { join } from "node:path"
import { parseEnv } from "node:util"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { ContainedPathError } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { containsSecret, redactSecrets, SECRET_REPLACEMENT } from "../../../../infra/redact-secrets.js"
import { AccessAssessmentSchema } from "../../../../protocol/modules/cloud-agents/access.js"
import { observeFileState } from "../../../agent-runtime/tools/file-edits/file-state.js"
import { RetainedFileEditAuthority } from "../../../agent-runtime/tools/file-edits/retained-file-edit-host.js"
import type { ProjectGuidance } from "../../../module-contract/module-project-task.js"
import type { RuntimeTool, ToolResult } from "../../../agent-runtime/tools/types.js"
import { cleanEnvironment, firstLine, GIT_TIMEOUT_MS } from "../landing/git-directory.js"
import { blobId } from "../landing/private-repository.js"
import { isEnvironmentFile, isForeign, isPrivateFile, SETUP_SCRIPT } from "../landing/project-files.js"

/** The only tools of the model that writes the setup script. They read the project's own files, start no command of the
 *  model's, and hand in one script. */

const MAX_FILE_BYTES = 2 * 1_024 * 1_024
const MAX_READ_CHARS = 40_000
const MAX_LISTED = 1_000
const MAX_SCRIPT_CHARS = 64_000
/** The file list of a project with some hundred thousand files. */
const MAX_LIST_BYTES = 64 * 1_024 * 1_024

const discovery = Schema.Struct({ proposals: AccessAssessmentSchema.fields.proposals, gaps: AccessAssessmentSchema.fields.gaps })
const decodeDiscovery = Schema.decodeUnknownOption(discovery, { onExcessProperty: "error" })

/** What the model handed in. */
export type Submission = { readonly kind: "script"; readonly script: string; readonly discovery?: typeof discovery.Type } | { readonly kind: "blocked"; readonly reason: string }

const ok = (content: string): ToolResult => ({ outcome: "ok", content })
const failed = (content: string): ToolResult => ({ outcome: "error", content })
const textOf = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined

/** The project's files by Git: tracked and new ones. Ignored files stay out. `withheld` are those that can hold a login or
 *  an environment, also tracked ones, which the model neither sees nor reads. */
export async function listProjectFiles(projectRoot: string, run: OwnedCommandRunner, signal: AbortSignal): Promise<{ readonly files: ReadonlySet<string>; readonly withheld: readonly string[] }> {
  const { exitCode, stdout, stderr } = await run(["git", "--no-optional-locks", "-C", projectRoot, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { env: cleanEnvironment(true), timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: MAX_LIST_BYTES, signal })
  signal.throwIfAborted()
  if (exitCode !== 0) throw new Error(`Git could not list the project's files: ${firstLine(stderr)}`)
  const paths = stdout.split("\0").filter((path) => path !== "" && !isForeign(path))
  return { files: new Set(paths.filter((path) => !isPrivateFile(path))), withheld: paths.filter(isPrivateFile) }
}

/** The bytes of a project file, or why there are none, as a text for the model. No link is followed. */
function readProjectFile(projectRoot: string, path: string): { readonly bytes: Buffer } | { readonly refusal: string; readonly large?: true } {
  const target = join(projectRoot, path)
  const state = observeFileState(target)
  if (state.kind !== "file") return { refusal: `${path} is a link or is not there now.` }
  if (state.size > MAX_FILE_BYTES) return { refusal: `${path} has ${state.size} bytes, which is too large to read.`, large: true }
  try {
    const bytes = RetainedFileEditAuthority.readDetachedBytes(target, projectRoot)
    return bytes === undefined ? { refusal: `${path} is not there now.` } : { bytes }
  } catch (error) {
    if (error instanceof ContainedPathError) return { refusal: `${path} is behind a link, which is not followed.` }
    throw error
  }
}

/** What a setting that holds a credential is called, at the end of its name or before a suffix. */
const CREDENTIAL_NAME = String.raw`(?:(?<!by|com)pass(?:word|wd|phrase|code)?|pwd|secret|token|credentials?|(?:api|access|private|signing|encryption)[-_]?key|_auth|authorization)(?:s|[-_][\w-]*|\d+)?`
const ENDS_WITH_CREDENTIAL_NAME = new RegExp(String.raw`${CREDENTIAL_NAME}["']?\s*$`, "i")
/** Such a setting tells something about a credential, as `TOKEN_FILE` does. */
const ABOUT_CREDENTIAL = /[-_](?:file|path|dir|url|uri|method|type|name|length|ttl|timeout|enabled|required)["']?\s*$/i
const namesCredential = (name: string): boolean => ENDS_WITH_CREDENTIAL_NAME.test(name) && !ABOUT_CREDENTIAL.test(name)

/** A shorter value, such as a port, is also part of ordinary text, so it is withheld only when its name is a credential's. */
const MIN_VALUE_CHARS = 4
const unquoted = (value: string): string => value.trim().replace(/^(["'])(.*)\1[,;]?$/, "$2")

interface PrivateValue { readonly value: string; readonly credential: boolean }

/** The values as the loaders of environment files read them, which end one at a `#` and let one go over several lines.
 *  @yields {PrivateValue} Each value, and each line of it, because a log can hold only one of them. */
function* environmentValues(text: string): Generator<PrivateValue> {
  for (const [name, value = ""] of Object.entries(parseEnv(text))) {
    yield { value, credential: namesCredential(name) }
    for (const line of value.split("\n")) yield { value: line, credential: false }
  }
}

/** The values that one line of such a file can hold.
 *  @yields {PrivateValue} What follows its first `=` and its first `:`, the text of an XML element, the password of an address, and
 *  the words of a line without a separator. */
function* valuesOf(line: string): Generator<PrivateValue> {
  const separators = ["=", ":"].map((separator) => line.indexOf(separator)).filter((at) => at !== -1)
  for (const at of separators) {
    const [value, credential] = [line.slice(at + 1), namesCredential(line.slice(0, at))]
    yield* [{ value, credential }, { value: value.replace(/\s+#.*$/, ""), credential }]
  }
  // A loader keeps only the last value of a name that comes twice, and a log can hold the first.
  yield* environmentValues(line)
  for (const [, name = "", value = ""] of line.matchAll(/([^<>\s]*)>([^<]+)</g)) yield { value, credential: namesCredential(name) }
  for (const [, value = ""] of line.matchAll(/:\/\/[^\s/@]*?:?([^\s/@:]+)@/g)) yield { value, credential: true }
  for (const [, value = ""] of line.matchAll(/\b(?:login|password|account)\s+(\S+)/gi)) yield { value, credential: true }
  if (separators.length === 0 && !/^\s*[#;]/.test(line)) yield* line.split(/[\s"'<>,]+/).filter((word) => word.length >= 8).map((value) => ({ value, credential: false }))
}

/** Every value in the private files that a build can have printed, the longest first. `held` are those that the build had,
 *  each with the id of its bytes, and `withheld` those that are there now. It is `too-large` when one of them cannot be
 *  read, and `outdated` when one that the build had is another now, so that nobody knows all values. Each value comes from
 *  the same bytes that were compared, so no save between the two goes unseen. */
export function withheldValues(projectRoot: string, withheld: readonly string[], held: { readonly [path: string]: string }): readonly string[] | "too-large" | "outdated" {
  // A value can be a part of the replacement, which stays whole as a value of its own.
  const values = new Set([SECRET_REPLACEMENT])
  const ids = new Map(Object.entries(held))
  for (const path of new Set([...ids.keys(), ...withheld])) {
    const read = readProjectFile(projectRoot, path)
    if ("large" in read) return "too-large"
    const id = ids.get(path)
    if (id !== undefined && !("bytes" in read && blobId(read.bytes, id) === id)) return "outdated"
    if (!("bytes" in read) || read.bytes.includes(0)) continue
    const text = read.bytes.toString("utf8")
    if (/(?:^|\/)\.pgpass$/i.test(path)) {
      for (const line of text.split(/\r?\n/)) {
        const password = /^(?:(?:[^:\\]|\\.)*:){4}(.+)$/.exec(line)?.[1]
        if (password) values.add(password.replace(/\\([:\\])/g, "$1"))
      }
    }
    if (/^\s*[{[]/.test(text)) {
      try {
        JSON.parse(text, (key, value) => {
          if (typeof value === "string" && value && (value.length >= MIN_VALUE_CHARS || namesCredential(key) || key === "auth")) values.add(value)
          return value
        })
      } catch { /* Other formats, including INI sections, also start with a bracket. */ }
    }
    for (const { value: raw, credential } of [...environmentValues(text), ...text.split(/\r?\n/).flatMap((line) => [...valuesOf(line)])]) {
      const value = unquoted(raw)
      // The log that a person sees is redacted already, so it can hold a value in that form.
      if (value.length >= (credential ? 1 : MIN_VALUE_CHARS)) values.add(value).add(redactSecrets(value))
    }
  }
  return [...values].toSorted((left, right) => right.length - left.length)
}

/** The end of a value with which a log begins that was cut inside it. */
function cutValue(text: string, values: readonly string[]): string | undefined {
  for (const value of values) for (let from = 1; from <= value.length - MIN_VALUE_CHARS; from += 1) if (text.startsWith(value.slice(from))) return value.slice(from)
  return undefined
}

/** Masks each place that a value covers, also where two overlap. A short one takes the whole word with it, because the rest
 *  of a word tells the few characters that are missing. */
function maskValues(text: string, values: readonly string[]): string {
  const covered = new Uint8Array(text.length)
  const inWord = (at: number): boolean => /\S/.test(text.charAt(at))
  for (const value of values) {
    for (let start = text.indexOf(value), end = 0; start !== -1; start = text.indexOf(value, end)) {
      end = start + value.length
      if (value.length < MIN_VALUE_CHARS) {
        while (inWord(start - 1)) start -= 1
        while (inWord(end)) end += 1
      }
      covered.fill(1, start, end)
    }
  }
  let masked = ""
  for (let from = 0; from < text.length;) {
    const next = covered.indexOf(covered[from] === 1 ? 0 : 1, from)
    const to = next === -1 ? text.length : next
    masked += covered[from] === 1 ? SECRET_REPLACEMENT : text.slice(from, to)
    from = to
  }
  return masked
}

const ASSIGNED_CREDENTIAL = new RegExp(String.raw`(${CREDENTIAL_NAME}["']?\s*(?:=>|[=:>])[ \t]*|--[\w-]*(?:password|secret|token|key)[ \t]+)[^\s][^\r\n]*`, "gi")

/** Masks what looks like a login by the words around it: the rest of a line after a name such as `_password` or `token`,
 *  and the user of an address. */
export function maskEvidence(text: string): string {
  return redactSecrets(text).replace(/(?:[^\r\n]*\\\r?\n)*[^\r\n]+/g, (command) => {
    // Masking the first line alone could remove the continuation and leave its value on the next line.
    if (command.includes("\n") && holdsCredential(command)) return SECRET_REPLACEMENT
    const masked = command
      .replace(ASSIGNED_CREDENTIAL, `$1${SECRET_REPLACEMENT}`)
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${SECRET_REPLACEMENT}@`)
    return holdsCredential(masked.replaceAll(SECRET_REPLACEMENT, "")) ? SECRET_REPLACEMENT : masked
  })
}

/** The part of a build's output that a model can get, or undefined when nothing readable is left of it. It holds no value
 *  of `values`, of an environment variable, or of what looks like a login or a key. */
export function safeDiagnostic(output: string, values: readonly string[]): string | undefined {
  const cut = cutValue(output, values)
  const text = maskEvidence(maskValues(cut === undefined ? output : `${SECRET_REPLACEMENT}${output.slice(cut.length)}`, values))
    .replace(/\b([A-Z][A-Z0-9_]*=)[^\s][^\r\n]*/g, `$1${SECRET_REPLACEMENT}`)
    .replace(/[A-Za-z0-9+_=-]{32,}/g, (run) => /\d/.test(run) && /[A-Za-z]/.test(run) ? SECRET_REPLACEMENT : run)
  return /[A-Za-z]{3}/.test(text.replaceAll(SECRET_REPLACEMENT, "").replace(/\b[A-Z][A-Z0-9_]*=/g, "")) ? text : undefined
}

/** Stands for what only the machine knows. No script holds this character. */
const REFERENCE = "\0"

/** The script, each command inside it, and each default of a variable as an assignment. A variable or the output of a
 *  command is `REFERENCE` in them. */
function withoutReferences(script: string): readonly string[] {
  const parts: string[] = []
  let text = script.replace(/\\\r?\n/g, "").replaceAll("\\$", "$")
  // The innermost ones first, until none is left.
  for (let before = ""; before !== text;) {
    before = text
    text = text
      .replace(/\$\{([!#]?\w*)(?:\[[^\]{}]*\])?([^{}]*)\}/g, (_match, name: string, operation: string) => {
        const [, operator, word = ""] = /^:?([-=+])([\s\S]*)$/.exec(operation) ?? []
        if (word === "") return REFERENCE
        if (operator !== "+") parts.push(`${name}=${word}`)
        return word
      })
      .replace(/\$\(([^()]*)\)|`([^`]*)`/g, (_match, command: string | undefined, quoted: string | undefined) => {
        parts.push(command ?? quoted ?? "")
        return REFERENCE
      })
  }
  return [...parts, text].map((part) => part.replace(/\$(?:\w+|[@*#?!$-])/g, REFERENCE))
}

/** The word of a line that starts at `from`, without its quotes. Quotes that opened before it can end inside it. */
function wordAt(line: string, from: number): string {
  let quote = ""
  let outer = ""
  let word = ""
  for (let at = 0; at < line.length; at += 1) {
    if (at === from) outer = quote
    const char = line.charAt(at)
    if (char === "\\") {
      at += 1
      if (at > from) word += line.charAt(at)
    } else if (quote === "" ? char === '"' || char === "'" : char === quote) {
      quote = quote === "" ? char : ""
    } else if (at >= from) {
      if (/\s/.test(char) && (quote === "" || quote === outer)) break
      if (quote === "" && /[;&|<>()]/.test(char)) break
      word += char
    }
  }
  return word
}

const NAMED = String.raw`(?<![\w.-])(?<name>[\w.-]*${CREDENTIAL_NAME})`
const SCHEME = String.raw`["']?(?:(?:basic|bearer|token)[ \t]+)?`
/** Each ends where the value of a credential starts. A `:` needs a key before it and one word behind it, which tells it from
 *  a sentence. */
const CREDENTIAL_STARTS = [
  String.raw`${NAMED}["']?(?:\+?=(?!=)|[ \t]+=>?[ \t]+|=>[ \t]*)${SCHEME}`,
  String.raw`(?:^[ \t]*(?:-[ \t]+)?|["'{,][ \t]*)["']?${NAMED}["']?[ \t]*:(?!:)[ \t]*${SCHEME}(?![ \t]*[\w-]+[ \t]+\w)`,
  String.raw`\bconfig[ \t]+(?:(?:set|--?[\w-]+)[ \t]+)*(?:[^\s=]*[/:])?${NAMED}["']?[ \t]+`,
  String.raw`(?<!\S)--(?!no-)(?:[\w-]*-)?(?:pass(?:word|wd|phrase)?|secret|token|(?:api|access|private|secret)-?key)[ \t]+(?!-)`,
  String.raw`\bcurl\b[^|;]*?[ \t](?:-u|--user)[ =]?[ \t]*["']?[^\s:"']*:`,
  String.raw`\b(?:mysql|mariadb)[\w-]*[ \t](?:[^|;]*?[ \t])?-p(?=\S)`,
  String.raw`\b(?:sshpass|(?:docker|podman)[ \t]+login)[ \t](?:[^|;]*?[ \t])?-p[ \t]*`,
  String.raw`\b(?:echo|printf)[ \t]+(?:-\w+[ \t]+)*(?:["']?%s(?:\\n)?["']?[ \t]+)?(?=[^|]*\|[^|]*(?:--password-stdin|--with-token|\bchpasswd\b))`,
].map((start) => new RegExp(start, "gi"))

/** Whether a word is a value, and no reference, switch, or placeholder such as `<token>`. */
const isLiteral = (word: string): boolean => /[\p{L}\p{N}]/u.test(word) && !/^(?:true|false|<[^<>]*>)$/i.test(word)
/** Such a name also stands for the file that holds the credential. */
const isFilePath = (name: string, word: string): boolean => /(?:credentials?|private[-_]?key|pwd)$/i.test(name) && /^(?:~|\.{1,2})?\//.test(word.replaceAll(REFERENCE, ""))

/** Whether a script holds a credential itself: a known kind of key, or a literal where one belongs. A reference, such as a
 *  variable without a default, is none. */
export function holdsCredential(script: string): boolean {
  if (containsSecret(script)) return true
  return withoutReferences(script).some((part) => {
    // GitHub defines the password `x-oauth-basic` for a token that is the user's name.
    for (const [, password = ""] of part.matchAll(/:\/\/[^\s/@:]*:([^\s/@]+)@/g)) if (password !== "x-oauth-basic" && isLiteral(password)) return true
    return part.split("\n").some((line) => CREDENTIAL_STARTS.some((start) => [...line.matchAll(start)].some(({ 0: match, index, groups }) => {
      const name = groups?.["name"] ?? ""
      const word = wordAt(line, index + match.length)
      return isLiteral(word) && !ABOUT_CREDENTIAL.test(name) && !isFilePath(name, word)
    })))
  })
}

function readFile(projectRoot: string, files: ReadonlySet<string>, path: string, from: number): ToolResult {
  if (isPrivateFile(path)) return failed(`${path} is ${isEnvironmentFile(path) ? "an environment file" : "a file that can hold a login"}. Its content is not available, and the script must work without it.`)
  if (!files.has(path)) return failed(`${path} is not a file of this project. list_files names them.`)
  const read = readProjectFile(projectRoot, path)
  if (!("bytes" in read)) return failed(read.refusal)
  if (read.bytes.includes(0)) return failed(`${path} is not a text file.`)
  // The whole text is masked before it is cut, so no cut leaves a part of a secret.
  const lines = maskEvidence(read.bytes.toString("utf8")).split("\n").slice(from - 1)
  let length = 0
  const shown = lines.slice(0, lines.findIndex((line) => (length += line.length + 1) > MAX_READ_CHARS) + 1 || lines.length)
  const rest = lines.length - shown.length
  return ok(`${shown.join("\n").slice(0, MAX_READ_CHARS)}${rest === 0 ? "" : `\n[${rest} more lines. Read on from line ${from + shown.length}.]`}`)
}

/** What is wrong with a script, as a text for the model, or undefined. */
async function scriptProblem(script: string, before: string | undefined, run: OwnedCommandRunner, signal: AbortSignal, platform: NodeJS.Platform): Promise<string | undefined> {
  if (script.length > MAX_SCRIPT_CHARS) return `The script has ${script.length} characters. The limit is ${MAX_SCRIPT_CHARS}.`
  if (!script.startsWith("#!/usr/bin/env bash\n")) return "The first line must be exactly #!/usr/bin/env bash."
  if (script.includes("\r") || script.includes("\0")) return "The script holds a carriage return or a NUL character. Use plain line feeds."
  if (!/^set -euo pipefail$/m.test(script)) return "The script must hold the line: set -euo pipefail"
  if (script.includes(SECRET_REPLACEMENT)) return `The script holds ${SECRET_REPLACEMENT}, which stands for a text that you did not get. Leave out that step.`
  if (holdsCredential(script)) return "The script holds what looks like a secret. Refer to a variable without a default, or leave out each step that needs one."
  if (script === before) return `That is the ${SETUP_SCRIPT} that is there already. Change what made the build fail.`
  // The Bash of a Windows computer is another system's, when there is one. The build reads the script there.
  if (platform === "win32") return undefined
  // Bash runs this file before it reads the script, also when it only checks the syntax.
  const { BASH_ENV: _startup, ...env } = process.env
  const { exitCode, stderr } = await run(["bash", "--noprofile", "--norc", "-n"], { stdin: script, env, signal })
  signal.throwIfAborted()
  return exitCode === 0 || exitCode === null ? undefined : `bash -n refuses the script:\n${stderr.trim().slice(0, 2_000)}`
}

export function createScriptTools({ projectRoot, files, before, run, signal, submit, assess, allowKeep, readSkill, platform = process.platform }: {
  readonly assess: boolean
  readonly allowKeep: boolean
  readonly readSkill: ProjectGuidance["readSkill"]
  readonly projectRoot: string
  readonly files: ReadonlySet<string>
  /** The script that is there now. */
  readonly before: string | undefined
  readonly run: OwnedCommandRunner
  readonly signal: AbortSignal
  readonly submit: (submission: Submission) => void
  readonly platform?: NodeJS.Platform
}): readonly RuntimeTool[] {
  return [
    {
      name: "list_files", action: "list", isConcurrencySafe: true,
      description: `Lists the tracked and new files of the project, relative to its root, ${MAX_LISTED} at most. With \`pattern\`, a glob such as \`**/package.json\`, it lists only the files that match.`,
      inputSchema: { type: "object", properties: { pattern: { type: "string" } }, additionalProperties: false },
      async execute(input) {
        const pattern = textOf(input["pattern"])
        const glob = pattern === undefined ? undefined : new Bun.Glob(pattern)
        const found = [...files].filter((path) => glob?.match(path) ?? true)
        return ok(found.length === 0 ? "No file matches." : `${found.slice(0, MAX_LISTED).join("\n")}${found.length > MAX_LISTED ? `\n[${found.length - MAX_LISTED} more files. Use a pattern.]` : ""}`)
      },
    },
    {
      name: "read_file", action: "file_read", isConcurrencySafe: true,
      description: "Reads one text file of the project, by the path that list_files gives. `from_line` starts at a later line, counted from 1. Secrets are masked.",
      inputSchema: { type: "object", properties: { path: { type: "string", minLength: 1 }, from_line: { type: "integer", minimum: 1 } }, required: ["path"], additionalProperties: false },
      async execute(input) {
        const from = input["from_line"]
        try {
          return readFile(projectRoot, files, textOf(input["path"]) ?? "", typeof from === "number" ? from : 1)
        } catch (error) {
          return failed(errorMessage(error))
        }
      },
    },
    {
      name: "read_skill", action: "file_read", isConcurrencySafe: true, uncappedOutput: true,
      description: "Read an installed skill and its dependencies as evidence of needed programs. Supply path for one listed resource and offset to continue reading. Nothing runs.",
      inputSchema: { type: "object", properties: { id: { type: "string" }, path: { type: "string", minLength: 1 }, offset: { type: "integer", minimum: 0 } }, required: ["id"], additionalProperties: false },
      async execute(input) {
        const body = readSkill(textOf(input["id"]) ?? "", textOf(input["path"]))
        if (body === undefined || body.includes("\0")) return failed("Skill or resource unavailable. Choose a listed id and text resource.")
        const offset = typeof input["offset"] === "number" ? input["offset"] : 0
        const masked = maskEvidence(body)
        const end = offset + MAX_READ_CHARS
        return ok(masked.slice(offset, end) + (end < masked.length ? "\n[Read on with offset " + end + ".]" : ""))
      },
    },
    {
      name: "submit", action: "ui_meta", isConcurrencySafe: false,
      description: `Ends your work. Give ${allowKeep ? "`keep: true` for an unchanged plan, " : ""}\`script\`, the complete text of ${SETUP_SCRIPT}, or \`blocked\`, when only a person can go on: one or two plain sentences that name the cause and what they can do. A script is checked first, and a refusal says what to correct.`,
      inputSchema: {
        type: "object", additionalProperties: false,
        properties: {
          script: { type: "string" }, blocked: { type: "string" },
          ...(allowKeep ? { keep: { type: "boolean" } } : {}),
          ...(assess ? {
            proposals: Schema.toJsonSchemaDocument(discovery.fields.proposals).schema,
            gaps: Schema.toJsonSchemaDocument(discovery.fields.gaps).schema,
          } : {}),
        },
      },
      async execute(input) {
        const script = textOf(input["script"])
        const reason = textOf(input["blocked"])?.trim()
        const keep = allowKeep && input["keep"] === true
        if ([keep, script !== undefined, reason !== undefined].filter(Boolean).length !== 1) return failed("Choose exactly one result.")
        if (reason !== undefined) {
          submit({ kind: "blocked", reason: maskEvidence(reason).slice(0, 600) })
          return { ...ok("Taken."), terminate: true }
        }
        const result = assess ? Option.getOrUndefined(decodeDiscovery({ proposals: input["proposals"], gaps: input["gaps"] })) : undefined
        if (assess && !result) return failed("Supply proposals and gaps, even if empty. Check names, sources, unique destinations and label limits. Report unsupported access as a gap.")
        const complete = script === undefined ? before : script.endsWith("\n") ? script : `${script}\n`
        if (complete === undefined) return failed("This project needs a script.")
        if (!allowKeep || complete !== before) {
          const problem = await scriptProblem(complete, before, run, signal, platform)
          if (problem !== undefined) return failed(problem)
        }
        submit({ kind: "script", script: complete, ...(result ? { discovery: result } : {}) })
        return { ...ok("Taken."), terminate: true }
      },
    },
  ]
}
