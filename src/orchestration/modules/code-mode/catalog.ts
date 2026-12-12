import type { CodeModeToolSet } from "./descriptors.js";
import { prepareToolCatalog, searchSignature, type ToolDescription } from "./script/tool-catalog.js";

const DESCRIPTION_LIMIT = 120;

type CatalogSurface = Pick<CodeModeToolSet, "revision" | "descriptors">;

function firstLine(description: string): string {
  const line = description.split("\n", 1)[0]?.trim() ?? "";
  return line.length > DESCRIPTION_LIMIT ? `${line.slice(0, DESCRIPTION_LIMIT - 3)}...` : line;
}

function fullCatalogLine(item: ToolDescription): string {
  const description = firstLine(item.description);
  return `${item.signature}${description.length === 0 ? "" : ` // ${description}`}`;
}

const CATALOG_PROMPT = `The Code Mode catalog below lists available namespaces, not their individual tools.

Search with specific keywords. To browse a namespace, omit \`query\`; use \`next.offset\` for additional pages. An exact tool path can also be used as the query.

\`searchCatalog\` is a global function. Never call it through \`tools\`.

- ${searchSignature}`;

/** The catalog text of the code-only tools, or undefined when there is no such tool and no namespace. */
function renderCatalog({ descriptors }: CatalogSurface, declared: Iterable<string>): string | undefined {
  const catalog = prepareToolCatalog(descriptors).tools;
  const namespaces = [...new Set([
    ...declared,
    ...catalog.flatMap((item) => item.path.includes(".") ? [item.path.slice(0, item.path.indexOf("."))] : []),
  ])].toSorted((left, right) => left.localeCompare(right));
  const topLevel = catalog.filter((item) => !item.path.includes(".")).map(fullCatalogLine);
  if (topLevel.length === 0 && namespaces.length === 0) return undefined;
  return [
    CATALOG_PROMPT,
    ...topLevel.length === 0 ? [] : [`## Top-level tools\n\n${topLevel.join("\n")}`],
    ...namespaces.length === 0 ? [] : [`## Namespaces\n\n${namespaces.map((name) => `- ${name}`).join("\n")}`],
  ].join("\n\n");
}

/** The catalog text of one runner's script surfaces. It holds the text of the
 *  last revision it rendered, so every request at that revision reuses it and
 *  prepares no signature again; a surface with no revision is rendered on each
 *  request. The index names each namespace with no tool count: a declared
 *  namespace whose tools have not arrived yet reads the same as after they
 *  arrive, so a server that connects after the first request leaves the
 *  `code` tool's description unchanged. */
export function createCatalogRenderer(): (tools: CatalogSurface, declared: Iterable<string>) => string | undefined {
  let held: { readonly revision: string; readonly text: string | undefined } | undefined;
  return (tools, declared) => {
    if (tools.revision !== undefined && held?.revision === tools.revision) return held.text;
    const text = renderCatalog(tools, declared);
    if (tools.revision !== undefined) held = { revision: tools.revision, text };
    return text;
  };
}
