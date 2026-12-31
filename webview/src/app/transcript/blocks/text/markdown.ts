import { decodeHTMLAttribute, decodeHTMLStrict } from "entities/decode"
import hljs from "highlight.js/lib/common"
import { Marked, type Token } from "marked"

import { linkDestination, type FileLinkMode, type LinkDestination } from "./link-destination.js"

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
 *  opens beside the client, so the page that shows the session stays. */
function linkHtml(destination: LinkDestination, title: string | null | undefined, label: string): string {
  switch (destination.kind) {
    case "web":
    case "page": return `<a href="${escapeHtml(destination.href)}" target="_blank" rel="noopener noreferrer"${titleAttribute(title)}>${label}</a>`
    case "file": return `<a role="link" tabindex="0" data-file="${escapeHtml(destination.path)}"${titleAttribute(title)}>${label}</a>`
    case "none": return label
  }
}

/** The tokens of a link label or an image description, with every image
 *  replaced by its description and every link by its label at any depth, so
 *  the markup they render holds no link that would nest inside another. */
function labelTokens(tokens: readonly Token[]): Token[] {
  return tokens.flatMap((token): Token[] => {
    if (token.type === "image" || token.type === "link") return labelTokens(token.tokens ?? [])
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
        const visible = this.parser.parseInline(label, this.parser.textRenderer).trim().length > 0
        return linkHtml(linkDestination(href, files), title, visible ? this.parser.parseInline(label) : escapeHtml(decodeHTMLAttribute(href)))
      },
      image({ href, title, tokens }) {
        const description = labelTokens(tokens)
        const text = this.parser.parseInline(description, this.parser.textRenderer).trim()
        const decoded = decodeHTMLAttribute(href)
        const image = (source: string) => `<img src="${escapeHtml(source)}" alt="${escapeHtml(text)}"${titleAttribute(title)}>`
        if (/^\s*(?:data|blob):/i.test(decoded)) return image(decoded)
        const destination = linkDestination(href, files)
        if (files === "address" && destination.kind === "page") return image(destination.href)
        const linked = destination.kind === "file" || (destination.kind === "web" && /^(?:https?:|[\\/]{2})/i.test(destination.href))
        const label = text.length > 0 ? this.parser.parseInline(description) : linked ? escapeHtml(decoded) : "image"
        return linked ? linkHtml(destination, title, label) : label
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
