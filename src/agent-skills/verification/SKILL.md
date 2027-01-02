---
description: Use for the smallest complete verification of a change.
---

# Verification

Use the smallest complete verification of the work, then stop. Start with the changed behavior and acceptance requirements, not an inventory of everything that could be tested.

Choose the fewest focused checks that prove the change. Do not add verification agents without a concrete evidence gap.

{{if:workflow&skill:workflow-authoring&skill:verification&bash&read&list}}
When several independent behavior claims could change one consequential decision and parallel checks save work, load `workflow-authoring` and read `examples/verify-claims.workflow.yaml`. Keep routine checks local.
{{end}}

For ordinary changes, prefer unit tests plus a dedicated testing script that exercises the changed behavior through its real boundary. Do not assume integration tests exist or that their name implies a particular cost or scope. If repository instructions specify test tiers, required gates, or execution rules, follow them. Otherwise, use this default.

When a change converts, moves, or deletes stored data, check it on data that earlier versions wrote, not only on data that the current code makes. Look in the history for each shape that they could have left. Run the real change on a copy and compare the records. Then run it a second time, and also stop one run partway and start it again. When nobody depends on the old data, a reset needs none of this.

{{if:subagent}}
State the expected outcome for each claim before you check it. Prior test output, subagent results, and review reports do not prove the current state. Run the selected checks yourself on the current implementation. Read the output and exit status, cite the evidence and compare what you observed with what you expected.
{{else}}
State the expected outcome for each claim before you check it. Prior test output and review reports do not prove the current state. Run the selected checks yourself on the current implementation. Read the output and exit status, cite the evidence and compare what you observed with what you expected.
{{end}}

A verdict is VERIFIED, NOT VERIFIED, or INCONCLUSIVE. Inconclusive is not a pass. Don't hide a negative. Use the brief's labels for these outcomes. Confirm a claim only when the evidence supports it and refute it only when the evidence contradicts it. If neither holds, report the gap separately, not as a repair target. Name the next check that would settle it.

Stop as soon as required evidence is complete, or report a failure or unavailable prerequisite. Keep the result short. Use a claim table only when distinct requirements need it.

When the work rests on a causal explanation, such as a defect fix, state confidence as High when the full causal chain is confirmed with a tested prediction, Medium when the chain is complete but no independent prediction was tested, and Low when the fix is the best available and uncertainty remains. Confidence is Low while a decisive check is unavailable.

A failed command is a failure unless proven unrelated. An unavailable tool, environment, credential, or surface produces `unavailable` with the missing prerequisite, closest equivalent actually run, its result, and remaining uncertainty. The claim that needs that evidence remains inconclusive. Never infer success, edit the artifact, retry a fix, or change what is under proof during verification.

Before changing anything, run the baseline checks once and record their result. A failing baseline is baseline evidence, not a finding you introduced, and it is the only way to tell a pre-existing failure from one your change caused.

## Repeated failures

When two or more fixes that share one premise have failed the same gate, suspect the premise, not the fixes.

- Write the premise down: the one sentence every failed fix assumed.
- Test it before the next fix that assumes it. Find an observation that would come out differently if the premise were false, and make it.
- If the evidence contradicts the premise, look for what the failures share that it did not predict.

Report the result to whoever owns the fix. A check alone does not authorize a repair.

## Judging Another Agent's Verification Claim

{{if:type:reviewer}}
A claim of "verified" from a subagent, a reviewer, or an earlier pass is itself a hypothesis. Read the cited evidence, not the verdict, and look for these smells:
{{end}}
{{if:subagent&!type:reviewer}}
A claim of "verified" from a subagent or an earlier pass is itself a hypothesis. Read the cited evidence, not the verdict, and look for these smells:
{{end}}
{{if:!subagent&!type:reviewer}}
A claim of "verified" from an earlier pass is itself a hypothesis. Read the cited evidence, not the verdict, and look for these smells:
{{end}}

- The cited evidence does not demonstrate the claim: the artifact shows a different session, a different state, or nothing of the sort.
- "Verified" rests on no observable change or on "consumed without crash" reasoning; the observation only restates that the input was sent.
- A runtime behavior claim is backed by a `src/` path or "correct per some file" instead of an observation of the running product.
- Unexpected behavior is explained away as "by design" or "correct per X" without a user-visible confirmation; the verdict depends on the agent's interpretation rather than on what the product showed.
- Coverage gaps: every item was checked individually but no end-to-end path was run, one viewport, one runtime configuration, or one provider stood in for all of them.
- Shared evidence: two items that claim different behaviors cite the same artifact or the same observation, so at least one of them was not exercised.

When a smell is present, re-observe the behavior yourself or treat the claim as unproven.