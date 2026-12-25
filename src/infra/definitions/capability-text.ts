/**
 * Capability-conditioned prompt text (ARCH-CONTEXT-033).
 *
 * A `CapabilityCheck` answers whether one capability term holds for the agent
 * that reads a text. A term is a logical tool identity (`bash`, `subagent`),
 * `skill:<id>`, `persona:<name>`, or `type:<id>`: an agent type that some
 * available persona has, `general`, a role, or a parent role such as
 * `reviewer`. Kernel tools are never terms. `section:<id>` holds while the
 * person has that section of the built-in instructions on
 * (ARCH-CONTEXT-051), and a passage that names it belongs to that section. The
 * core system prompt also reads `purpose:unattended-chat`, and the engineering
 * doctrine reads `purpose:launched-agent`; only the render of each answers
 * its term.
 *
 * Bundled Flywheel text marks a capability-specific passage with whole-line
 * markers, `{{if:a|b&!c}}`, an optional `{{else}}`, and `{{end}}`. `|` separates
 * alternatives, `&` joins the conditions of one alternative, and `!` before a
 * term makes a condition that holds when the term does not: the block holds
 * when every condition of any one alternative holds. Markers do not nest.
 */

/** Whether one capability term holds. Pure: the same term gives the same answer for the life of the check. */
export type CapabilityCheck = (term: string) => boolean;

/** Whether `has` holds a tool that starts another agent, which every sentence about delegated work and children needs. */
export const startsAgents = (has: CapabilityCheck): boolean => has("subagent") || has("workflow");

/** Whether the agent commits and pushes its finished changes: only a shell can, and the person can turn it off. A
 *  sentence of another section that speaks of publication takes the words of a change that nobody publishes when this
 *  does not hold. */
export const publishes = (has: CapabilityCheck): boolean => has("bash") && has("section:publishing");

/** The prefix of the term that holds while a section of the built-in instructions is on. */
export const SECTION_TERM = "section:";

/** A run of prompt text and the section that it belongs to: undefined for text that joins none, which the coverage
 *  test reports. The texts of a list of runs, in order, are the whole text. */
export interface SectionRun {
  readonly section: string | undefined;
  readonly text: string;
}

export const runsText = (runs: readonly SectionRun[]): string => runs.map((run) => run.text).join("");

/** `runs` with each neighbour of one section in one run. */
function mergeRuns(runs: readonly SectionRun[]): readonly SectionRun[] {
  const merged: SectionRun[] = [];
  for (const run of runs) {
    const last = merged.at(-1);
    if (last !== undefined && last.section === run.section) merged[merged.length - 1] = { ...run, text: last.text + run.text };
    else merged.push(run);
  }
  return merged;
}

/** Joins `parts` with `separator`, which goes to the part behind it. A part with no run, such as one whose section
 *  is off, leaves no separator. */
export function joinRuns(parts: readonly (readonly SectionRun[])[], separator: string): readonly SectionRun[] {
  return mergeRuns(parts.filter((part) => part.length > 0).flatMap(([first, ...rest], index) =>
    first === undefined || index === 0 ? [...first ? [first] : [], ...rest] : [{ ...first, text: separator + first.text }, ...rest]));
}

/** `runs` without the whitespace at the start and at the end of their text. */
export function trimRuns(runs: readonly SectionRun[]): readonly SectionRun[] {
  const kept = [...runs];
  for (let first = kept[0]; first !== undefined; first = kept[0]) {
    const text = first.text.trimStart();
    if (text !== "") { kept[0] = { ...first, text }; break; }
    kept.shift();
  }
  for (let last = kept.at(-1); last !== undefined; last = kept.at(-1)) {
    const text = last.text.trimEnd();
    if (text !== "") { kept[kept.length - 1] = { ...last, text }; break; }
    kept.pop();
  }
  return kept;
}

const IF_MARKER = /^\{\{if:([^}]*)\}\}$/;
const ELSE_MARKER = "{{else}}";
const END_MARKER = "{{end}}";
/** A line that divides a text into chapters. */
const RULE = "---";

interface MarkedLine {
  readonly text: string;
  readonly section: string | undefined;
}

/** The lines between two rules of a text. */
interface Chapter {
  readonly lines: MarkedLine[];
  /** Whether a block of the chapter left lines out. */
  shortened: boolean;
}

/** The chapters of `text` that `has` renders. A chapter that a left-out block emptied is dropped. */
function renderedChapters(text: string, has: CapabilityCheck): readonly Chapter[] {
  let chapter: Chapter = { lines: [], shortened: false };
  const chapters = [chapter];
  let block: { readonly line: number; readonly holds: boolean; readonly section: string | undefined; inElse: boolean } | undefined;
  for (const [index, line] of text.split("\n").entries()) {
    const marker = line.trim();
    const lineNumber = index + 1;
    const opened = IF_MARKER.exec(marker);
    if (opened) {
      if (block) throw new Error(`Capability marker at line ${lineNumber} opens a block inside the block opened at line ${block.line}; markers do not nest`);
      const alternatives = (opened[1] ?? "").split("|").map((alternative) => alternative.split("&").map((term) => term.trim()));
      if (alternatives.flat().some((term) => term.length === 0)) throw new Error(`Capability marker at line ${lineNumber} names an empty term`);
      if (alternatives.flat().some((term) => term === "!")) throw new Error(`Capability marker at line ${lineNumber} names an empty term`);
      const holds = (condition: string): boolean => condition.startsWith("!") ? !has(condition.slice(1)) : has(condition);
      const section = alternatives.flat().map((condition) => condition.replace(/^!/, "")).find((term) => term.startsWith(SECTION_TERM))?.slice(SECTION_TERM.length);
      block = { line: lineNumber, holds: alternatives.some((conditions) => conditions.every(holds)), section, inElse: false };
    } else if (marker === ELSE_MARKER) {
      if (!block) throw new Error(`Capability marker {{else}} at line ${lineNumber} is outside a block`);
      if (block.inElse) throw new Error(`Capability marker {{else}} at line ${lineNumber} repeats the else of the block opened at line ${block.line}`);
      block.inElse = true;
    } else if (marker === END_MARKER) {
      if (!block) throw new Error(`Capability marker {{end}} at line ${lineNumber} is outside a block`);
      block = undefined;
    } else if (block && block.holds === block.inElse) {
      chapter.shortened = true;
    } else if (line === RULE) {
      chapter = { lines: [], shortened: false };
      chapters.push(chapter);
    } else {
      chapter.lines.push({ text: line, section: block?.section });
    }
  }
  if (block) throw new Error(`Capability block opened at line ${block.line} has no {{end}}`);
  return chapters.filter(({ lines, shortened }) => !shortened || lines.some((line) => line.text.trim() !== ""));
}

/**
 * Render `text` for `has`: each `{{if:...}}` block keeps the lines of its first
 * branch when every condition of any one alternative holds, else the lines of its `{{else}}` branch or
 * nothing. Marker lines never reach the output; every other line is kept byte
 * for byte, so a text with no markers renders unchanged. A chapter between two `---` rules that its blocks left
 * empty goes away with its rule.
 *
 * The runs carry the section that each block names. A blank line or a rule outside a block goes to the run beside it.
 *
 * Throws an Error that names the line number for a nested `{{if:}}`, an empty
 * term, an `{{else}}` or `{{end}}` outside a block, a second `{{else}}`, or a
 * block that the text does not close.
 */
export function renderCapabilitySections(text: string, has: CapabilityCheck): readonly SectionRun[] {
  const lines = renderedChapters(text, has).flatMap((chapter, index) => [...index === 0 ? [] : [{ text: RULE, section: undefined }], ...chapter.lines]);
  const runs: SectionRun[] = [];
  let between = "";
  for (const [index, line] of lines.entries()) {
    const rendered = index === 0 ? line.text : `\n${line.text}`;
    if (line.section === undefined && (line.text.trim() === "" || line.text === RULE)) between += rendered;
    else {
      runs.push({ section: line.section, text: between + rendered });
      between = "";
    }
  }
  const last = runs.pop();
  if (between !== "" || last) runs.push({ section: last?.section, text: (last?.text ?? "") + between });
  return mergeRuns(runs);
}

/** The text of `renderCapabilitySections`. */
export function renderCapabilityText(text: string, has: CapabilityCheck): string {
  return runsText(renderCapabilitySections(text, has));
}
