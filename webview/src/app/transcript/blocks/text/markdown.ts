import { decodeHTMLAttribute, decodeHTMLStrict } from "entities/decode"
import hljs from "highlight.js/lib/common"
import { Marked, type Token, type Tokens } from "marked"

import { codeFileReference, fullReference, linkDestination, pullRequestName, repeatsReference, shortReference, type FileLinkMode, type FileReference, type LinkDestination } from "../../../../../../src/protocol/client/reply-links.js"

/** Renders model output.
 *
 *  Everything passing through here is untrusted: it is model text, tool output,
 *  and file contents. The webview's CSP already refuses inline script, but a
 *  renderer that emits raw HTML would still allow markup that lies about the
 *  interface, so HTML in the source is escaped rather than passed through.
 *  Links allow HTTP(S), mail, telephone, and anchor destinations. A file on
 *  the session's machine renders as a link with no address, which the view
 *  opens over the chat (PI-REMOTE-059): the browser has nothing to follow.
 *  `FileLinkMode` states where a text does not open its files.
 *  Other schemes and invalid URLs render only their formatted labels. An image
 *  on another host renders as a link to it: an inline image would make the
 *  client fetch from any host the text names, which tells that host the
 *  reader's address and when they read. An image file is a link too, so
 *  rendering transfers nothing. An image the client holds (`data:`, `blob:`)
 *  stays inline.
 *
 *  Streaming makes the second problem: half a fence, an unterminated bold, an
 *  incomplete link. The live block is reparsed on every token so a partially
 *  arrived document renders as the finished one will, rather than flickering
 *  through broken intermediate states; the blocks before it are settled and
 *  rendered once (see `createMarkdownStream`). */
const renderers = { open: createRenderer("open"), label: createRenderer("label"), address: createRenderer("address") }

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function titleAttribute(title: string | null | undefined): string {
  // Marked preserves complete title entities, but escapes incomplete ones.
  return title ? ` title="${escapeHtml(decodeHTMLStrict(title))}"` : ""
}

/** A link to `destination` around `label`, which is already markup, or `label`
 *  alone when the destination is not one the policy above allows. An address
 *  opens beside the client, so the page that shows the session stays. `text`
 *  is the label without markup: a label that only repeats a pull request
 *  address or a file shows the short form, and the link keeps the whole one. */
function linkHtml(destination: LinkDestination, title: string | null | undefined, label: string, text: string): string {
  switch (destination.kind) {
    case "web": {
      const pullRequest = pullRequestName(destination.href)
      if (pullRequest !== undefined) {
        const bare = text === destination.href
        return webLink(destination.href, title ?? (bare ? destination.href : undefined), PULL_REQUEST_MARK + (bare ? escapeHtml(pullRequest) : label), `pull-request${wholeClass(bare ? pullRequest : text)}`)
      }
      return webLink(destination.href, title, label)
    }
    case "page": return webLink(destination.href, title, label)
    case "file": return repeatsReference(text, destination) ? referenceHtml(destination, title)
      : fileLink(destination, title, label)
    case "none": return label
  }
}

function webLink(href: string, title: string | null | undefined, label: string, kind?: string): string {
  return `<a${kind === undefined ? "" : ` class="${kind}"`} href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${titleAttribute(title)}>${label}</a>`
}

function fileLink(file: FileReference, title: string | null | undefined, label: string, attributes = ""): string {
  const line = file.line === undefined ? "" : ` data-line="${file.line}"`
  // The path comes decoded, so it is no source of entities as an authored title is.
  const shown = title ? titleAttribute(title) : ` title="${escapeHtml(fullReference(file))}"`
  return `<a${attributes} role="link" tabindex="0" data-file="${escapeHtml(file.path)}"${line}${shown}>${label}</a>`
}

/** A file by its name and line. The whole path is its title and its accessible name. */
function referenceHtml(file: FileReference, title?: string | null): string {
  const name = shortReference(file)
  return fileLink(file, title, `<code>${escapeHtml(name)}</code>`, ` class="file-reference${wholeClass(name)}" aria-label="${escapeHtml(fullReference(file))}"`)
}

/** A short label moves to the next line whole. A longer one could be wider than a phone, so it may break. */
const wholeClass = (label: string): string => label.length <= 32 ? " whole" : ""

/** Two branches and the arrow between them, in the line weight of the client's icons. */
const PULL_REQUEST_MARK = '<svg class="pull-request-mark" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="Pull request"><path d="M4 1.75a1.75 1.75 0 1 0 0 3.5a1.75 1.75 0 1 0 0-3.5zM4 10.75a1.75 1.75 0 1 0 0 3.5a1.75 1.75 0 1 0 0-3.5zM12 10.75a1.75 1.75 0 1 0 0 3.5a1.75 1.75 0 1 0 0-3.5zM4 5.25v5.5M12 10.75V6.5A2.5 2.5 0 0 0 9.5 4H7.5M9 2L7 4l2 2"/></svg>'

/** Code inside a link's label. The label is the link, so the code names no second one. */
interface LabelCode extends Tokens.Codespan { readonly label: true }

/** The tokens of a link label or an image description, with every image
 *  replaced by its description and every link by its label at any depth, so
 *  the markup they render holds no link that would nest inside another. */
function labelTokens(tokens: readonly Token[]): Token[] {
  return tokens.flatMap((token): Token[] => {
    if (token.type === "image" || token.type === "link") return labelTokens(token.tokens ?? [])
    if (token.type === "codespan") return [{ ...token, label: true }]
    return "tokens" in token && token.tokens ? [{ ...token, tokens: labelTokens(token.tokens) }] : [token]
  })
}

function createRenderer(files: FileLinkMode): Marked {
  return new Marked({
    gfm: true,
    // A model writes a list of numbers or names one per line without the two
    // trailing spaces that CommonMark asks for, so each newline breaks the line.
    breaks: true,
    // Escaped, not sanitized after the fact: nothing downstream has to be trusted
    // to strip the right things.
    async: false,
    renderer: {
      link({ href, title, tokens }) {
        const label = labelTokens(tokens)
        // A label with no visible text shows the address, so the link can be seen.
        const address = decodeHTMLAttribute(href)
        const text = decodeHTMLStrict(this.parser.parseInline(label, this.parser.textRenderer)).trim()
        return linkHtml(linkDestination(address, files), title, text.length > 0 ? this.parser.parseInline(label) : escapeHtml(address), text || address)
      },
      image({ href, title, tokens }) {
        const description = labelTokens(tokens)
        const text = this.parser.parseInline(description, this.parser.textRenderer).trim()
        const decoded = decodeHTMLAttribute(href)
        const image = (source: string) => `<img src="${escapeHtml(source)}" alt="${escapeHtml(text)}"${titleAttribute(title)}>`
        if (/^\s*(?:data|blob):/i.test(decoded)) return image(decoded)
        const destination = linkDestination(decoded, files)
        if (files === "address" && destination.kind === "page") return image(destination.href)
        const linked = destination.kind === "file" || (destination.kind === "web" && /^(?:https?:|[\\/]{2})/i.test(destination.href))
        const label = text.length > 0 ? this.parser.parseInline(description) : linked ? escapeHtml(decoded) : "image"
        return linked ? linkHtml(destination, title, label, text || decoded) : label
      },
      codespan(token: Tokens.Codespan | LabelCode) {
        // Only the client that opens files knows the directory of a path in code.
        const file = files === "open" && !("label" in token) ? codeFileReference(token.text) : undefined
        return file ? referenceHtml(file) : `<code>${escapeHtml(token.text)}</code>`
      },
      br() {
        // The newline shows as nothing after the break, and keeps the text that
        // Find compares with the source of the reply.
        return "<br>\n"
      },
      html(token) {
        // Raw HTML in model output renders as the text it is.
        return escapeHtml(typeof token === "string" ? token : token.raw)
      },
      code(token) {
        const language = typeof token === "string" ? undefined : token.lang
        const text = typeof token === "string" ? token : token.text
        const known = language && hljs.getLanguage(language) ? language : undefined
        const body = known
          ? hljs.highlight(text, { language: known, ignoreIllegals: true }).value
          : escapeHtml(text)
        const label = known ? `<span class="code-lang">${escapeHtml(known)}</span>` : ""
        // The copy button is plain markup here and acts through the view's one
        // delegated click, since this HTML is inserted, not rendered.
        return `<pre class="code"><span class="code-tools">${label}<button type="button" class="code-copy" aria-label="Copy code">Copy</button></span><code>${body}</code></pre>`
      },
    },
  })
}

/** One advance of a document that is still arriving. */
interface MarkdownStep {
  /** True when the source no longer extends what was settled, so everything
   *  rendered so far is stale and this step's markup replaces it. */
  readonly reset: boolean
  /** Markup for the blocks this advance settled, to append after what was
   *  already emitted. Empty when no block completed. */
  readonly settledHtml: string
  /** Markup for the live tail, replacing the previous advance's tail. */
  readonly tailHtml: string
}

export interface MarkdownStream {
  advance(source: string): MarkdownStep
}

/** Renders a document that is still arriving, one settled block at a time.
 *
 *  A streaming reply is re-rendered on every token. Parsing the whole document
 *  and rebuilding all of its markup each time costs time proportional to its
 *  length, so a long plan being written makes every token dearer than the
 *  last, and a phone stalls under it. A top-level block cannot change once
 *  another block follows it: nothing in Markdown reaches back across a block
 *  boundary except an unterminated fence, which is itself the last block. So
 *  each advance lexes only the text after the settled prefix, emits the markup
 *  of the blocks that just settled once, and renders the last block alone. */
export function createMarkdownStream(files: FileLinkMode): MarkdownStream {
  const marked = renderers[files]
  let settled = ""
  return {
    advance(source) {
      const reset = !source.startsWith(settled)
      if (reset) settled = ""
      const tokens = marked.lexer(source.slice(settled.length))
      // The last block is live. Trailing blank lines belong to it: a blank line
      // after a paragraph does not finish it as far as a following heading
      // underline or list is concerned.
      let cut = tokens.length
      while (cut > 0 && tokens[cut - 1]?.type === "space") cut -= 1
      cut = Math.max(0, cut - 1)
      const settledTokens = tokens.slice(0, cut)
      for (const token of settledTokens) settled += token.raw
      return { reset, settledHtml: marked.parser(settledTokens), tailHtml: marked.parser(tokens.slice(cut)) }
    },
  }
}

/** Highlights a standalone body such as a tool result or a file preview, where
 *  the content is code rather than prose. */
export function renderCode(source: string, filetype?: string): string {
  const known = filetype && hljs.getLanguage(filetype) ? filetype : undefined
  return known ? hljs.highlight(source, { language: known, ignoreIllegals: true }).value : escapeHtml(source)
}
