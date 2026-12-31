import { decodeHTMLAttribute } from "entities/decode"

/** What a text does with the files that it links. `open`: the client opens
 *  them. `label`: nothing states the directory that a path means, so a file
 *  is its label alone. `address`: the host opens files itself (the editor),
 *  so a relative destination stays the address that the text wrote. */
export type FileLinkMode = "open" | "label" | "address"

/** What a destination in model text leads to. Only `web` and `page` may become
 *  an anchor: the browser would answer a file's path with a page of the
 *  client's own origin, so a file opens in the client instead. */
export type LinkDestination =
  /** An address of another site, or a mail or telephone address. */
  | { readonly kind: "web"; readonly href: string }
  /** An anchor, or in `address` mode any address relative to the page. */
  | { readonly kind: "page"; readonly href: string }
  /** A file on the machine of the session, by its path without a line suffix. */
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "none" }

// The base classifies relative destinations only; it never enters the output.
const RELATIVE_BASE = new URL("https://flywheel.invalid/")

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/
/** `:12`, `:12:3`, and `:12-20`, as tools print a place in a file. */
const LINE_SUFFIX = /:\d+(?::\d+|-\d+)?$/
/** A file name with a line, which the URL parser reads as a scheme. A port follows `localhost`. */
const NAME_WITH_LINE = /^(?!localhost:)[^\\/:]+:\d+(?::\d+|-\d+)?$/i

/** Classifies a destination as Marked's token holds it. Marked keeps character
 *  references in href tokens, so it is decoded once here. */
export function linkDestination(token: string, files: FileLinkMode): LinkDestination {
  const href = decodeHTMLAttribute(token)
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
    if (url.protocol === "file:") return file(filePathOf(url), files)
    return NAME_WITH_LINE.test(href) ? file(href, files) : { kind: "none" }
  }
  if (files === "address" || href.startsWith("#")) return { kind: "page", href }
  // Without a path the destination is the page itself, which is no file.
  return file(href.replace(/[?#].*$/s, ""), files)
}

/** `file:///C:/a` names `C:/a`, and a host names a network path. */
function filePathOf(url: URL): string {
  if (url.host !== "") return `//${url.host}${url.pathname}`
  return url.pathname.replace(/^\/(?=[A-Za-z]:)/, "")
}

function file(written: string, files: FileLinkMode): LinkDestination {
  const path = decoded(written.replace(/#L\d+(?:-L?\d+)?$/, "").replace(LINE_SUFFIX, ""))
  return path === "" || files === "label" ? { kind: "none" } : { kind: "file", path }
}

/** A path whose percent signs are no escapes is the path as it is written. */
function decoded(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}
