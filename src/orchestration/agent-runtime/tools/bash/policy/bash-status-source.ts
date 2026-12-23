import type { Node } from "web-tree-sitter";
import { extractShellCommand, gitSubcommand, type ParsedCommand } from "./bash-command-parts.js";
import { resolveShellWrappers } from "./bash-write-wrappers.js";

/** Which programs set the exit status of a Bash command, as its syntax tells. */
export interface ShellStatusSource {
  /** Whether exit code 1 of each stage of the pipeline that a successful run ends with is an answer: a search found
   *  nothing, or a comparison found a difference. Undefined when the syntax does not tell which pipeline that is. */
  readonly answeringStages?: readonly boolean[];
  /** Present when only the last statement can set the exit code and its last stage is a search program.
   *  `indirect`: a wrapper or a redirection of that stage can fail with the same code. */
  readonly finalSearch?: "direct" | "indirect";
}

const SEARCH_PROGRAMS = new Set(["rg", "grep", "egrep", "fgrep"]);
const COMPARISON_PROGRAMS = new Set(["diff", "cmp"]);
/** Wrappers that use the codes of an empty search for failures of their own. */
const AMBIGUOUS_WRAPPERS = new Set(["xargs", "sudo", "doas"]);
/** Builtins that can end the script before its last statement, or run text that this parse does not see. */
const STATUS_TAKERS = new Set(["exit", "exec", "trap", "eval", "source", "."]);
/** A redirection that opens no file, or only the null device, so it cannot fail. */
const SAFE_REDIRECT = /^\d*(?:[<>]&(?:\d+|-)|&?>>?\s*\/dev\/null)$/;

interface Pipeline {
  readonly stages: readonly Node[];
  /** It is the end of an `&&` list, so an earlier command can set the status instead. */
  readonly conditional: boolean;
}

const statements = (node: Node): Node[] => node.namedChildren.filter((child): child is Node => child !== null && child.type !== "comment");

function joined(parts: readonly (Pipeline | undefined)[]): Pipeline | undefined {
  const known = parts.filter((part) => part !== undefined);
  return known.length < parts.length ? undefined : { stages: known.flatMap(({ stages }) => stages), conditional: known.some(({ conditional }) => conditional) };
}

/** The pipeline that `node` runs last when it succeeds. The parser nests a redirection inside a pipeline around the
 *  whole `&&` list before it, and puts what follows a heredoc's start inside the heredoc's redirection. */
function lastPipeline(node: Node): Pipeline | undefined {
  switch (node.type) {
    case "negated_command":
      return undefined;
    case "pipeline":
      return joined(statements(node).map(lastPipeline));
    case "list": {
      const last = node.children.some((child) => child?.type === "||") ? undefined : lastPipeline(statements(node).at(-1) ?? node);
      return last && { ...last, conditional: true };
    }
    case "redirected_statement": {
      const body = node.childForFieldName("body");
      const heredocs = statements(node).filter(({ type }) => type === "heredoc_redirect");
      if (!body || heredocs.some((heredoc) => heredoc.childForFieldName("right"))) return undefined;
      return joined([body, ...heredocs.flatMap(statements).filter(({ type }) => type === "pipeline")].map(lastPipeline));
    }
    default:
      return { stages: [node], conditional: false };
  }
}

function stageAnswer(node: Node): "comparison" | NonNullable<ShellStatusSource["finalSearch"]> | undefined {
  if (node.type !== "command") return undefined;
  const programs: string[] = [];
  const resolution = resolveShellWrappers(extractShellCommand(node), "bash", undefined, (name) => programs.push(name));
  if (resolution.kind !== "command") return undefined;
  const { name, rawArgs } = resolution;
  if (COMPARISON_PROGRAMS.has(name)) return "comparison";
  if (!SEARCH_PROGRAMS.has(name) && !(name === "git" && gitSubcommand(rawArgs) === "grep")) return undefined;
  return programs.some((program) => AMBIGUOUS_WRAPPERS.has(program)) ? "indirect" : "direct";
}

/** `set -e` and `set -o pipefail` let another command set the status. */
function changesStatusRules({ name, rawArgs }: ParsedCommand): boolean {
  return STATUS_TAKERS.has(name) || (name === "set" && rawArgs.some((arg) => /^-[A-Za-z]*e/.test(arg) || arg === "errexit" || arg === "pipefail"));
}

/** Reads `root`, the parse of one command, whose simple commands are `commands`. */
export function shellStatusSource(root: Node, commands: readonly ParsedCommand[]): ShellStatusSource {
  const statement = root.hasError ? undefined : statements(root).at(-1);
  const pipeline = statement && lastPipeline(statement);
  if (!statement || !pipeline) return {};
  const answers = pipeline.stages.map(stageAnswer);
  const answeringStages = answers.map((answer) => answer !== undefined);
  const finalSearch = answers.at(-1);
  if (finalSearch === undefined || finalSearch === "comparison" || pipeline.conditional || commands.some(changesStatusRules)) return { answeringStages };
  const opensFile = statement.descendantsOfType("file_redirect").some((redirect) => redirect !== null && !SAFE_REDIRECT.test(redirect.text));
  return { answeringStages, finalSearch: opensFile ? "indirect" : finalSearch };
}
