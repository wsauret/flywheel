---
description: Use to optimize a measurable outcome or benchmark competing designs, algorithms or rules.
---

# Design by experiment

Keep the person's decisions fixed. Follow project procedures, including instructions named by path. Respect permissions, approvals and spending limits. One owner sets the comparison and makes the recommendation. If assigned one part, do only that part and return the evidence in the requested format.
{{if:optimize&bash}}

**Small optimization.** When you own a measurable improvement, use these steps instead of the full comparison below. For advice only, change nothing. For independent structural alternatives, use the full comparison. Never start a long experiment unless the person chooses it.

1. Inspect the real task and existing benchmarks. Clarify only an ambiguity that could change the choice. Fix a representative workload. Independently measure a separate case on the original that could defeat the improvement. Preserve the original source and unrelated work.
2. Call `optimize` with `action: baseline` before editing. Set `cwd` to the copy you will edit if it is not the current directory. Put the outcome, workload, scope, required behavior and stopping limit in `brief`. Set `metric`, `unit`, `direction` (`lower` or `higher`), and the `measure` and `checks` commands. Have `measure` print `METRIC name=value` from the real run. Use scratch for any adapter. Set `deterministic` to false for variable measures such as timings, true only for exact measures such as byte counts.
3. Start from the best passing version. Make one reversible change. Call `action: trial` with its `idea`. Keep the workload, conditions and checks fixed. The tool repeats close wins. Only a gain beyond variation with passing checks qualifies. A tie, regression, failed check or missing result cannot win. When you make a check, test or build faster, plant a failure that the original catches: the faster version must catch it too, also from a warm cache after another file changed. Fewer checks are lost coverage, not speed. Undo only your own losing edits.
4. The tool records the baseline, best and latest trial, not source. After interruption, read `action: status` and check the files before continuing. Do not restart automatically or reuse another task's baseline.
5. Stop at the goal, the limit or no informative next trial. Verify the actual final code against the original on both cases. Report the gain, median and range for variable measures, costs and gaps. Keep the original if no gain holds. Return to the surrounding task.
{{end}}

Skip routine work and settled choices. If one fact decides, use one focused probe. Keep small local comparisons in one task. If you cannot run a test, mark its prediction untested.
{{if:skill:research}}
Only if a hard design needs outside ideas, load `research` for Discover and finish synthesis before local trials. Use the checked synthesis, its cases and its evaluation instructions for one comparison, not a second run.
{{end}}

## Prepare the comparison

State what must work, what matters most and what result would change the choice. Separate constraints from preferences. Do not invent weights or thresholds.

Choose representative cases, preferably real ones. Include a case where predictions differ and a nearby behavior to preserve. Freeze inputs, case IDs, units and acceptable equivalents. Specify which costs count. Fix the denominator for each rate. Report raw counts without inventing a denominator. Count the work requested, not how each option groups its output.

Use one independent scorer or precise scoring rule for every option. Check that it accepts a known success and catches a known failure. Derive expectations from requirements or independent evidence. Discard circular references, including copies of a contender's logic.

Follow project rules for selecting references and keeping evaluation blind. Keep withheld answers from builders. Without reliable labels, compare against each independent reference separately. If the choice of reference could change the decision and no rule settles it, show the tradeoff and ask the person. Test observable properties and state their limits. Agreement alone does not prove accuracy.

Cache costly inputs once. Keep outputs by case and the scoring procedure for replay without repeating source operations. Preserve original results separately.

Replay the current approach first, or the simplest viable baseline if none exists. Diagnose baseline failures against the inputs, scoring rule and real behavior. Stop here only if the evidence rules out the alternatives, not just because the baseline passes.

## Compare mechanisms

Consider different representations, owners or algorithms before tuning one. For substantial improvements, set an ambitious stretch target relative to the baseline. Include a contender that tests the structural change needed to reach it. Use the original decision rule to score it. If options share a doubtful premise, include one that breaks it. Exclude an option before building only with concrete evidence that rules it out.
{{if:workflow&skill:workflow-authoring&bash&read&list}}

For a substantial comparison, load `workflow-authoring` after checking the baseline and launch its comparison pattern if offered and permitted. Pass the alternatives, frozen cases, scorer, baseline evidence and decision rule. This is the comparison, not a second run.
{{end}}

Build the smallest working version of every plausible alternative. Isolate the difference and exercise the real component that decides the claim. Run related variants in one harness with one builder. Keep results for each variant. Split only independent work. Run it in parallel when safe, but protect timed runs from contention.

Benchmark the baseline and each alternative on the same cases under the same conditions. For costly runs, screen all options on a small sample before testing survivors on the full sample. For substantial comparisons, have a separate evaluator check every option. If independent evaluation is unavailable, report the gap. Replay the common scorer on saved outputs where possible.

## Follow up

Before eliminating a design, verify that its mechanism ran and the scorer accepted equivalent correct outcomes. Isolate shared failures and rerun every affected option. If the test changes, explain why and rescore all contenders.

Investigate unexplained results and repeat close or noisy measurements when they could change the choice. Stop when the goal is met, the budget runs out or no affordable round can change the decision. Otherwise test fixes for the leader's worst gap, including useful parts of other options. Retest earlier successes and confirm tuned results on fresh cases.

## Decide

Show the baseline and every option in one compact table. Give each measure its own column. Include counts, units, spread, gains, regressions and costs where relevant. Show where results differed or say none did. Explain exclusions, missing results and how to replay the check. Separate observations from predictions. Name the smallest check that could close each material gap. An untested option has not lost.

Apply the agreed decision rule to the measurements. The evaluator checks the benchmark and the evidence, not which design sounds better. Recommend the best measured result under the original constraints and priorities, including no change if it wins. State what would reverse the recommendation and report any case that did. Report no feasible winner if none qualifies. Treat differences within noise as inconclusive. Leave unresolved tradeoffs to the person, not a vote or your favorite theory.

A comparison alone does not authorize delivery. If asked only to compare, stop with the recommendation. When implementation is in scope, follow the existing approval and delivery process. Verify the chosen design through its real entry point.
