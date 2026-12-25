import { describe, expect, it } from "bun:test";
import { ASSIGNMENT_POINTS } from "../../../src/orchestration/modules/subagents/execution/prompts.js";
import { evidence, planning } from "../../fixtures/upstream/plan-writing/excerpts.json";
import { bodyFor, bundled } from "./_bundled-skills.js";

/** Each sentence that Flywheel copied from a tested upstream text, with every change that it made to it. */
const COPIED: readonly { readonly name: string; readonly source: string; readonly ledger: readonly (readonly [string, string])[]; readonly text: () => string }[] = [
  {
    name: "implied situations", source: planning.excerpts.implied_situations, text: () => bodyFor(bundled.get("design")),
    ledger: [
      ["The five", "the five"],
      ["the spec implies but no task's tests exercise", "the request implies but no check exercises"],
      [" \u2014 one line each", ": one line each"],
      ["The spec is a vision document: it says", "The request says"],
      ["Write the list here, once, with the spec in front of you. Then, for each line, add the test that pins it to the task that owns the code, in that task's own step style.", "For each line, add the test that pins it."],
    ],
  },
  { name: "empty list", source: planning.excerpts.empty_list, ledger: [["An empty section means", "An empty list means"]], text: () => bodyFor(bundled.get("design")) },
  {
    name: "read and cite", source: evidence.excerpts.read_and_cite, text: () => bodyFor(bundled.get("design")),
    ledger: [
      ["A `direct:` basis", "A claim about code"],
      ["the agent read itself in this run", "you read yourself in this session"],
      ["The grounding summary orients the agent", "A summary, a memory, or another agent's report orients you"],
      ["an idea's evidence comes only from the summary", "a claim's evidence comes only from one"],
    ],
  },
  {
    name: "plan reader", source: planning.excerpts.plan_reader, text: () => bodyFor(bundled.get("implementation-planning")),
    ledger: [["Assume they write", "Assume that the builders write"], ["values from the spec", "values from the design"], ["prove each task", "prove each milestone"]],
  },
  { name: "code body", source: planning.excerpts.code_body, ledger: [["The implementer writes", "The builder writes"], ["exact copy the spec fixes", "exact copy the design fixes"]], text: () => bodyFor(bundled.get("implementation-planning")) },
  {
    name: "plan is decisions", source: planning.excerpts.plan_is_decisions, text: () => bodyFor(bundled.get("implementation-planning")),
    ledger: [["the implementer cannot", "the builder cannot"], ["no task defines", "no milestone defines"], [", and the self-review catches both.", "."]],
  },
  {
    name: "proportion", source: planning.excerpts.proportion, text: () => bodyFor(bundled.get("implementation-planning")),
    ledger: [["to the spec's", "to the design's"], ["than the spec it", "than the design it"], ["and check that each step is still unambiguous", "and check that each milestone is still unambiguous"]],
  },
  {
    name: "contents of a dispatch", source: planning.excerpts.dispatch_contents, text: () => ASSIGNMENT_POINTS,
    ledger: [
      ["Your dispatch should contain: ", ""],
      ["one line on where this task fits in the project", "which part of the work is the child's, with one line on where it fits"],
      ["the brief path, introduced as \"read this first \u2014 it is your requirements, with the exact values to use verbatim\"", "what to read first: the files, or the path of a design file, introduced as \"read this first\""],
      ["interfaces and decisions from earlier tasks that the brief cannot know", "interfaces, decisions, and findings that the child cannot find in the design or the code"],
      ["you noticed in the brief", "you noticed"],
      ["the report-file path and report contract.", "what to report, and for a change the narrowest check that proves it and what that check shows on the unchanged code"],
    ],
  },
];

describe("plan and prompt wording copied from a tested source", () => {
  it.each(COPIED)("differs from its source only as the ledger states: $name", ({ source, ledger, text }) => {
    const adapted = ledger.reduce((copy, [from, to]) => {
      expect(copy.split(from), from).toHaveLength(2);
      return copy.replace(from, to);
    }, source);
    expect(text()).toContain(adapted);
  });
});
