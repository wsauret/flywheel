/** What the links and the code of a reply lead to. Both clients read a reply
 *  through these rules, so an address or a path is a link on each of them or
 *  on none. Bun-free and DOM-free. */

/** What a text does with the files that it links. `open`: the client opens
 *  them. `label`: nothing states the directory that a path means, so a file
 *  is its label alone. `address`: the host opens files itself (the editor),
 *  so a relative destination stays the address that the text wrote. */
export type FileLinkMode = "open" | "label" | "address"

/** A file as a reply names it. */
export interface FileReference {
  /** The path without its line suffix. */
  readonly path: string
  /** The place in the file as tools print it, such as `:12` or `:12-20`, or nothing. */
  readonly place: string
  /** The first line of the place. */
  readonly line?: number
}

/** What a destination in model text leads to. Only `web` and `page` may become
 *  an anchor: the browser would answer a file's path with a page of the
 *  client's own origin, so a file opens in the client instead. */
export type LinkDestination =
  /** An address of another site, or a mail or telephone address. */
  | { readonly kind: "web"; readonly href: string }
  /** An anchor, or in `address` mode any address relative to the page. */
  | { readonly kind: "page"; readonly href: string }
  /** A file on the machine of the session. */
  | { readonly kind: "file" } & FileReference
  | { readonly kind: "none" }

// The base classifies relative destinations only; it never enters the output.
const RELATIVE_BASE = new URL("https://flywheel.invalid/")

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/
/** `:12`, `:12:3`, and `:12-20`, as tools print a place in a file, and `#L12-L20`, as web pages do. */
const PLACE = /(?::(\d+)(?::\d+|-\d+)?|#L(\d+)(?:-L?(\d+))?)$/
/** A file name with a line, which the URL parser reads as a scheme. A port follows `localhost`. */
const NAME_WITH_LINE = /^(?!localhost:)[^\\/:]+:\d+(?::\d+|-\d+)?$/i

/** Classifies a destination whose character references are decoded. */
export function linkDestination(href: string, files: FileLinkMode): LinkDestination {
  // Marked percent-encodes nothing, so a backslash in a Windows path is still one.
  if (files !== "address" && WINDOWS_PATH.test(href)) return file(href, files)
  let url: URL
  try {
    url = new URL(href, RELATIVE_BASE)
  } catch {
    return { kind: "none" }
  }
  if (url.origin !== RELATIVE_BASE.origin) {
    if (["http:", "https:", "mailto:", "tel:"].includes(url.protocol)) return { kind: "web", href }
    if (files === "address") return { kind: "none" }
    if (url.protocol === "file:") return file(filePathOf(url) + url.hash, files)
    return NAME_WITH_LINE.test(href) ? file(href, files) : { kind: "none" }
  }
  if (files === "address" || href.startsWith("#")) return { kind: "page", href }
  // Without a path the destination is the page itself, which is no file.
  return file(href, files)
}

/** `file:///C:/a` names `C:/a`, and a host names a network path. */
function filePathOf(url: URL): string {
  if (url.host !== "") return `//${url.host}${url.pathname}`
  return url.pathname.replace(/^\/(?=[A-Za-z]:)/, "")
}

function file(written: string, files: FileLinkMode): LinkDestination {
  const { path, ...place } = fileReference(written)
  const named = decoded(WINDOWS_PATH.test(written) ? path : path.replace(/[?#].*$/s, ""))
  return named === "" || files === "label" ? { kind: "none" } : { kind: "file", path: named, ...place }
}

/** A path whose percent signs are no escapes is the path as it is written. */
function decoded(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

function fileReference(written: string): FileReference {
  const match = PLACE.exec(written)
  const line = match?.[1] ?? match?.[2]
  if (!match || line === undefined) return { path: written, place: "" }
  const place = match[2] === undefined ? match[0] : `:${line}${match[3] === undefined ? "" : `-${match[3]}`}`
  return { path: written.slice(0, match.index), place, line: Number(line) }
}

const SEGMENT = String.raw`[\p{L}\p{N}_.@+$()[\]-]+`
/** A path of plain names that ends in a file name with an extension. */
const CODE_PATH = new RegExp(String.raw`^(?:[A-Za-z]:[\\/]|/)?(?:${SEGMENT}[\\/])*[\p{L}\p{N}_.@+$()[\]-]*\.[A-Za-z]\w*$`, "u")
/** A host starts an address, and a port follows it as a line follows a file. */
const HOST = /^[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|edu|gov|io|dev|ai|co|local|internal)(?=\/|$)/i

/** The file that inline code names, or undefined for any other code. A name
 *  without a directory is a file only with a line, because `foo.bar` and
 *  `example.com` are names too. Nobody has looked at the disk: a path that
 *  reads as a file is one. */
export function codeFileReference(code: string): FileReference | undefined {
  const reference = fileReference(code)
  if (!CODE_PATH.test(reference.path) || HOST.test(reference.path)) return undefined
  return reference.line !== undefined || /[\\/]/.test(reference.path) ? reference : undefined
}

/** The path and the place, as a tool prints them. */
export const fullReference = ({ path, place }: FileReference): string => path + place

/** The file name and the place, for a surface that keeps the path elsewhere. */
export const shortReference = ({ path, place }: FileReference): string => (path.split(/[\\/]/).at(-1) ?? path) + place

/** Whether the text of a file link only repeats the file, so it says nothing of its own. */
export function repeatsReference(text: string, reference: FileReference): boolean {
  const withoutPlace = { path: reference.path, place: "" }
  return [reference, withoutPlace].some((named) => text === fullReference(named) || text === shortReference(named))
}

const PULL_REQUEST = /^https:\/\/github\.com\/[a-z\d-]+\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits|checks|changes))?\/?$/i

/** The short name of the GitHub pull request at `address`, such as `flywheel #1612`. */
export function pullRequestName(address: string): string | undefined {
  const match = PULL_REQUEST.exec(address)
  return match ? `${match[1]} #${match[2]}` : undefined
}

const PULL_REQUEST_PREFIX = "https://github.com/"

function startsPullRequest(text: string): boolean {
  if (!text.startsWith(PULL_REQUEST_PREFIX)) return text !== "" && PULL_REQUEST_PREFIX.startsWith(text)
  const [owner = "", repository = "", pull, number, ...rest] = text.slice(PULL_REQUEST_PREFIX.length).split("/")
  return /^[\w-]*$/.test(owner) && /^[\w.-]*$/.test(repository)
    && (pull === undefined || (number === undefined ? "pull".startsWith(pull) : pull === "pull" && number === "")) && rest.length === 0
}

/** `source` without a pull request address, a link destination, or a code name
 *  that is still arriving at its end. Each of them takes another and mostly
 *  shorter form when it is complete, so to show its parts would move the lines
 *  around it. Only for text that still grows: the caller shows the whole text
 *  as soon as it cannot. */
export function withoutUnfinishedReference(source: string): string {
  const line = source.slice(source.lastIndexOf("\n") + 1)
  const from = unfinishedFrom(line)
  // A code block shows its text as it is written.
  if (from === undefined || (source.match(/^\s*(?:[-*>]\s+)*(?:```|~~~)/gm)?.length ?? 0) % 2 === 1) return source
  return source.slice(0, source.length - line.length + from)
}

function unfinishedFrom(line: string): number | undefined {
  const tick = line.lastIndexOf("`")
  // Ticks that touch open or close a code block.
  if (tick >= 0 && line[tick - 1] !== "`" && line.split("`").length % 2 === 0) return /^[^\s`]*$/.test(line.slice(tick + 1)) ? tick : undefined
  const destination = /\]\([^\s)]*$/.exec(line)
  if (destination) return destination.index + 1
  const word = /[^\s(<["'*_]*$/.exec(line)
  return word && startsPullRequest(word[0]) ? word.index : undefined
}
