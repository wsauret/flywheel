import * as path from "node:path";
import type { Node } from "web-tree-sitter";
import { loadTreeSitterParser } from "../src/infra/parsing/tree-sitter-parser.js";

// `src/infra/platform/files/project-state-directory.ts` alone answers where the
// data of a project is (ARCH-DIRECTORIES-003). A join of `.flywheel` to a
// project path anywhere else is a second answer.
//
// The check sees the name `.flywheel`, or the constant that holds it, where it
// becomes a path: an argument of `join` or `resolve`, an argument that follows
// the base folder of any other call, such as `readFileUnder`, a component of a
// contained open, a part of a template or of a string that is appended, and a
// relative name such as `.flywheel/skills`. A path below an account home passes,
// because the account's own folder has the same name. The check knows an account
// home by the name of the value.

const FOLDER_CONSTANT = "FLYWHEEL_DIR_NAME";
const PATH_JOINS = new Set(["join", "resolve"]);
const CONTAINED_OPENS = new Set(["openContainedDirectory", "openExistingContainedDirectory", "withContainedDirectory"]);
const ACCOUNT_HOME = /\b(?:accountHome|home|homedir|environmentAccountHome|HOME)\b/;
const RELATIVE_NAME = /^\.flywheel(?:\/\S*)?$/;

export interface StateDirectoryJoin {
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
}

interface StateDirectoryJoinAllowance {
  readonly file: string;
  readonly snippet: string;
  readonly reason: string;
}

/** Every place outside an account home that may name the folder. */
export const STATE_DIRECTORY_JOIN_ALLOWANCES: readonly StateDirectoryJoinAllowance[] = [
  { file: "src/infra/platform/files/project-state-directory.ts", snippet: "join(projectRoot, FLYWHEEL_DIR_NAME)", reason: "The owner's answer." },
  { file: "src/infra/platform/files/project-state-directory.ts", snippet: "join(projectRoot, FLYWHEEL_DIR_NAME) as ProjectStateDir", reason: "The owner makes the type." },
  { file: "src/infra/platform/files/project-state-directory.ts", snippet: "folder as ProjectStateDir", reason: "The entry is the data folder of a project whose data is there." },
  { file: "src/infra/projects/startup-selection.ts", snippet: "join(current, FLYWHEEL_DIR_NAME)", reason: "The search for a project from the start folder looks for the name." },
  { file: "src/infra/platform/files/paths.ts", snippet: `\`\${FLYWHEEL_DIR_NAME}/memory/USER.json\``, reason: "The account's memory, relative to the account home." },
  { file: "src/orchestration/workspace-state/state-git-exclude.ts", snippet: `\`/\${posix}/\${FLYWHEEL_DIR_NAME}/\``, reason: "A pattern of the Git exclude file, not a path that is opened." },
  { file: "src/orchestration/modules/cloud-agents/landing/private-repository.ts", snippet: `\`\${FLYWHEEL_DIR_NAME}/\``, reason: "A pattern of the Git exclude file, not a path that is opened." },
];

/** The places in one source file that join the data folder's name to a path
 *  other than an account home, or that cast a value to `ProjectStateDir`. */
export async function findStateDirectoryJoins(file: string, source: string): Promise<readonly StateDirectoryJoin[]> {
  if (!source.includes(".flywheel") && !source.includes(FOLDER_CONSTANT) && !source.includes("as ProjectStateDir")) return [];
  const parser = await loadTreeSitterParser(path.extname(file) === ".tsx" ? "tsx" : "typescript");
  const tree = parser.parse(source);
  if (!tree) throw new Error(`failed to parse ${file}`);
  const found = new Map<number, StateDirectoryJoin>();
  const visit = (node: Node): void => {
    const joined = joinedAt(node);
    if (joined) found.set(joined.id, { file, line: joined.startPosition.row + 1, snippet: joined.text });
    for (const child of node.namedChildren) if (child) visit(child);
  };
  visit(tree.rootNode);
  tree.delete();
  return [...found.values()];
}

/** The findings that no allowance covers, and the allowances that cover nothing. */
export function reviewStateDirectoryJoins(joins: readonly StateDirectoryJoin[], allowances = STATE_DIRECTORY_JOIN_ALLOWANCES) {
  const covers = (join: StateDirectoryJoin, allowance: StateDirectoryJoinAllowance): boolean => join.file === allowance.file && join.snippet === allowance.snippet;
  return {
    violations: joins.filter((join) => !allowances.some((allowance) => covers(join, allowance))),
    unused: allowances.filter((allowance) => !joins.some((join) => covers(join, allowance))),
  };
}

function joinedAt(node: Node): Node | undefined {
  if (node.type === "as_expression") return node.namedChildren.at(-1)?.text === "ProjectStateDir" ? node : undefined;
  if (node.type === "template_string") return templateJoins(node.text) ? node : undefined;
  if (node.type === "string") {
    const text = node.text.slice(1, -1);
    if (text.startsWith("/.flywheel") && node.parent?.type === "binary_expression") return isAccountPath(node.parent.childForFieldName("left")) ? undefined : node.parent;
    if (!RELATIVE_NAME.test(text)) return undefined;
    return joinOf(node) ?? (text.includes("/") && !isAccountArgument(node) ? node : undefined);
  }
  return node.type === "identifier" && node.text === FOLDER_CONSTANT ? joinOf(node) : undefined;
}

/** The call that joins `component` to its first argument, unless that is an
 *  account home. A name that is itself the first argument, as in
 *  `names.includes(".flywheel")`, joins nothing outside `join` and `resolve`. */
function joinOf(component: Node): Node | undefined {
  const inArray = component.parent?.type === "array";
  const list = inArray ? component.parent?.parent : component.parent;
  const call = list?.type === "arguments" ? list.parent : undefined;
  if (call?.type !== "call_expression") return undefined;
  const callee = call.childForFieldName("function");
  const name = callee?.childForFieldName("property")?.text ?? callee?.text ?? "";
  const base = list?.namedChildren[0];
  const joins = inArray ? CONTAINED_OPENS.has(name) : PATH_JOINS.has(name) || base?.id !== component.id;
  return joins && !isAccountPath(base) ? call : undefined;
}

/** Whether `node` is an argument of a call whose first argument is an account home. */
function isAccountArgument(node: Node): boolean {
  return node.parent?.type === "arguments" && isAccountPath(node.parent.namedChildren[0]);
}

function templateJoins(template: string): boolean {
  if (/^`(?:\.flywheel|\$\{FLYWHEEL_DIR_NAME\})\/\S*`$/.test(template)) return true;
  return [...template.matchAll(/\$\{([^{}]*)\}\/(?:\.flywheel(?![\w-])|\$\{FLYWHEEL_DIR_NAME\})/g)].some(([, base = ""]) => !ACCOUNT_HOME.test(base));
}

function isAccountPath(node: Node | null | undefined): boolean {
  return node !== null && node !== undefined && ACCOUNT_HOME.test(node.text);
}
