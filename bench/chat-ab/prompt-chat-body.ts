import { Schema } from "effect";
import type { Node } from "web-tree-sitter";
import { loadTreeSitterParser } from "../../src/infra/parsing/tree-sitter-parser.js";

function quotedText(value: string, quote: string): string {
  const encoded = JSON.stringify(value).slice(1, -1);
  if (quote === '"') return encoded;
  if (quote === "'") return encoded.replaceAll('\\"', '"').replaceAll("'", "\\'");
  // Template literals keep line feeds as source lines, but must not interpolate the trial text.
  return value.replaceAll("\\", "\\\\").replaceAll("\r", "\\r").replaceAll("`", "\\`").replaceAll("${", "\\${");
}

/** Change a single literal fragment without granting the delta access to any TypeScript expression. */
async function changeChatBody(source: string, needle: string, replacement: string): Promise<string> {
  const parser = await loadTreeSitterParser("typescript");
  const tree = parser.parse(source);
  if (!tree) throw new Error("The pinned chat source could not be parsed");
  try {
    if (tree.rootNode.hasError) throw new Error("The pinned chat source is invalid");
    const edits: { start: number; end: number; text: string }[] = [];
    const visit = (node: Node): void => {
      const children = node.namedChildren.filter(child => child !== null);
      if (node.type === "string" || node.type === "template_string") {
        const quote = source.charAt(node.startIndex);
        const old = quotedText(needle, quote);
        const next = quotedText(replacement, quote);
        const first = node.startIndex + 1;
        const last = node.endIndex - 1;
        const forbidden = children.filter(child => child.type === "template_substitution" || child.type === "escape_sequence");
        for (let start = source.indexOf(old, first); start >= first && start + old.length <= last; start = source.indexOf(old, start + 1)) {
          const end = start + old.length;
          if (forbidden.some(child => child.type === "template_substitution"
            ? start < child.endIndex && end > child.startIndex
            : (start > child.startIndex && start < child.endIndex) || (end > child.startIndex && end < child.endIndex))) continue;
          const right = source.charAt(end);
          if (quote === "`" && ((source.charAt(start - 1) === "$" && (next[0] ?? right) === "{")
            || (next.endsWith("$") && right === "{"))) {
            throw new Error("The rule is adjacent to a TypeScript interpolation boundary");
          }
          edits.push({ start, end, text: next });
        }
      }
      for (const child of children) visit(child);
    };
    visit(tree.rootNode);
    const edit = edits[0];
    if (!edit || edits.length !== 1) throw new Error("The exact rule or anchor must match one chat body string fragment");
    return source.slice(0, edit.start) + edit.text + source.slice(edit.end);
  } finally {
    tree.delete();
  }
}

if (import.meta.main) {
  try {
    const input = Schema.Struct({ source: Schema.String, needle: Schema.String, replacement: Schema.String });
    const { source, needle, replacement } = Schema.decodeUnknownSync(input)(await Bun.stdin.json());
    if (!/\S\s+\S/.test(needle)) throw new Error("A chat body rule or anchor must be prompt prose");
    await Bun.write(Bun.stdout, await changeChatBody(source, needle, replacement));
  } catch {
    // Diagnostics do not echo private rule text or the changed source.
    process.exitCode = 1;
  }
}
