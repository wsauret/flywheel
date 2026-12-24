/**
 * Write tool - whole-file creation and replacement.
 *
 * Creates a file with the provided content, including parent directories, or
 * replaces an existing file whose current version this agent loop has read.
 * Display metadata lives in `infra/substrate/output/tools/displays/write.ts`.
 */

import { LineEndingRestorer } from "../../../../infra/substrate/file-mutations/file-edit/text-file.js";
import { canonicalMutationPath } from "../../../../infra/process/locks/file-mutation-queue.js";
import { type FileEditAuthority, FileEditRefusal } from "../file-edits/file-edit-operation.js";
import { errnoCode } from "../../../../infra/platform/files/system-error.js";
import { sha256Of } from "../../../../infra/substrate/runtime-facts/content-evidence.js";
import { publishToolFileEdits, type ScriptPublication } from "./file-edit-tool-adapter.js";
import { RetainedFileEditAuthority } from "../file-edits/retained-file-edit-host.js";
import { resolveToolPath, sessionPathInput } from "../files/tool-paths.js";
import type { RuntimeTool, RuntimeToolInput, ToolContext, ToolResult } from "../types.js";

/** Read output pastes back as `N|text` on every line; a real file almost never does. */
function looksLikeReadOutput(content: string): boolean {
  // The first line decides for almost every file, without a split of the whole text.
  if (!/^\s*\d+\|/.test(content)) return false;
  const lines = content.split("\n").filter((line) => line !== "");
  return lines.length > 0 && lines.every((line) => /^\s*\d+\|/.test(line));
}

/** A replacement is an edit of the whole file (PI-AGENT-049): an existing BOM stays, and each line ending in
 *  `content` takes the replaced file's ending in the same position, then the file's first ending. A file with
 *  no line ending has no style to keep, so `content` keeps its own endings. */
function replacementText(before: string, content: string): string {
  const bom = before.startsWith("\uFEFF") && !content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = /[\r\n]/.test(before) ? new LineEndingRestorer(before).restore(content, { start: 0, end: before.length }) : content;
  return bom + body;
}

interface WholeFileTarget {
  readonly path: string;
  /** The tool that a refusal names for a change of a part of the file. */
  readonly updateTool?: string | undefined;
  /** Set for a change that a script makes: how it learns of the publication. */
  readonly script?: ScriptPublication;
}

interface WholeFileChange extends WholeFileTarget {
  /** The largest existing file that the change can replace, when it is not the bound of a text edit. */
  readonly maxBytes?: number;
  /** The new content, or undefined to delete the file. */
  readonly after: (authority: FileEditAuthority) => string | Uint8Array | undefined;
}

/** Creates, replaces or deletes one whole file. An existing file changes only at the version that this agent loop
 *  verifiably read or wrote (ARCH-TOOLS-016), and a symbolic link never changes. */
export function publishWholeFile(context: ToolContext, { path, updateTool, script, maxBytes, after }: WholeFileChange): Promise<ToolResult> {
  const editTool = updateTool ?? context.toolNames?.presented("edit") ?? "edit";
  const readTool = context.toolNames?.presented("read") ?? "read";
  return publishToolFileEdits(context, {
    label: "Write",
    paths: [path],
    script,
    admit: (resolvedPath) => {
      try {
        return RetainedFileEditAuthority.admitWritable(resolvedPath, undefined, maxBytes);
      } catch (error) {
        // A symlink in the final position opens as ELOOP under O_NOFOLLOW; write never replaces a link.
        if (errnoCode(error) === "ELOOP") throw new FileEditRefusal(`write refused: ${path} is a symbolic link. Write to the file it points to instead.`);
        throw error;
      }
    },
    plan: async ([admitted]) => {
      if (!admitted) throw new Error(`${path} was not admitted`);
      const { authority } = admitted;
      const boundedDiff = script !== undefined;
      const before = authority.admittedSnapshot();
      if (!before) {
        const metadata = authority.defaultPublicationMetadata();
        const content = after(authority);
        if (content === undefined) throw Object.assign(new Error(`${path} does not exist`), { code: "ENOENT" });
        return [{ admitted, after: content, boundedDiff, ...(metadata ? { metadata } : {}) }];
      }
      // A context without a ledger has seen nothing, so it may only create.
      switch (context.readLedger ? context.readLedger.versionStaleness(authority.canonicalPath, await sha256Of(before.content)) : "unread") {
        case "unread":
          throw new FileEditRefusal(`write refused: ${path} already exists, and this run has no verified version of it: no ${readTool} tool read, shell output that showed it whole, or file edit. Read it with ${readTool} before you replace the whole file, or use ${editTool} to change part of it.`);
        case "changed":
          throw new FileEditRefusal(`write refused: ${path} differs from the version that this run last read or wrote. Read it again with ${readTool}, then write.`);
      }
      return [{ admitted, after: after(authority), boundedDiff }];
    },
  });
}

/** Publishes `content` as the whole text of a file, by the rules of a text write. */
export async function publishWholeText(context: ToolContext, { content, ...target }: WholeFileTarget & { readonly content: string }): Promise<ToolResult> {
  if (looksLikeReadOutput(content)) {
    return { content: "write refused: every line of the content starts with a read line-number prefix such as 12|. Send the file text without the prefixes.", outcome: "error" };
  }
  return publishWholeFile(context, { ...target, after: (authority) => {
    if (authority.admittedFile === undefined) return content;
    if (authority.text === undefined) throw new FileEditRefusal(`write refused: ${target.path} is not valid UTF-8 text, so write cannot replace it.`);
    return replacementText(authority.text, content);
  } });
}

const WRITE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Absolute or cwd-relative path",
    },
    content: {
      type: "string",
      description: "Complete file content",
    },
  },
  required: ["path", "content"],
} as const;

/** Builds file writes, naming the owning surface's update tool in refusals. `shell`: the tree's agents have one, whose
 *  output can show a file's current version. */
function createWriteDefinition(shell: boolean, updateTool?: string): RuntimeTool {
  return {
    name: "write",
    action: "file_write",
    description: `Create a file or replace a whole existing file, including any parent directories. Replacement needs the file's current version, shown whole by the read tool${shell ? " or a shell command's output" : ""}, or written by a file edit in this run; a search result or a partial view does not count. Use the file-editing tool to change part of a file. Never create documentation or README files unless asked.`,
    inputSchema: WRITE_INPUT_SCHEMA,
    // Mutates the filesystem: not gate-safe, but the target is declarable,
    // so disjoint writes in one batch overlap in time (path-scoped gate
    // admission, ARCH-TOOLS-004). The per-realpath queue below is defense in depth
    // for writers outside this gate's scope, e.g. a concurrent subagent.
    isConcurrencySafe: false,
    prepareAdmission: async (input, context) => sessionPathInput(input, context, "new-file"),
    reservedPaths: (input, executionCwd) =>
      typeof input.path === "string" && input.path.trim() !== ""
        ? [canonicalMutationPath(resolveToolPath(executionCwd, input.path))]
        : [],
    async execute(input: RuntimeToolInput, context: ToolContext): Promise<ToolResult> {
      if (typeof input.path !== "string") {
        return { content: "write was called without a 'path' string. Provide the absolute or cwd-relative path of the file as 'path'.", outcome: "error" };
      }
      if (typeof input.content !== "string") {
        return { content: "write requires a 'content' string. Provide the complete file contents as 'content'. Write creates or replaces the file; it does not append.", outcome: "error" };
      }
      return publishWholeText(context, { path: input.path, content: input.content, updateTool });
    },
  };
}

export const writeDefinition = createWriteDefinition(true);
/** The write tool of a tree without a shell (ARCH-CONTEXT-033). */
export const shelllessWriteDefinition = createWriteDefinition(false);
