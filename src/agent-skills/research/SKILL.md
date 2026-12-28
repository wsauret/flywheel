---
description: Use for broad research. For open-ended external design ideas, route through Discover before searching the web.
---

# Research

Start with one research question, its scope and constraints, and known source boundaries. Cite primary evidence for each material claim. Distinguish verified fact, inference, and unresolved gap. In Discover, keep every angle's findings until synthesis: a shared source does not mean an identical claim.

{{if:subagent&type:explorer}}
This skill owns the research explorer dispatch: whether to dispatch explorers at all, how to split the question into facets, what each explorer brief carries, and how their findings consolidate. The protocol below states that method; a caller composes it and does not restate or override it.
{{end}}

{{ref:research-protocol}}

## Test the synthesis

These steps are for the caller, not the search or synthesis agents.

{{if:web}}
For Discover, read the complete synthesis before choosing a test. Check coverage, gaps and evidence, not just completion status. Retrieve omitted results. Resume or redo missing, partial or invalid work where permitted and repeat affected synthesis. If recovery fails, report incomplete research and stop short of the affected decision. Never treat an incomplete synthesis as evidence.
{{end}}

If the request or assignment ends at research or synthesis, or testing is unavailable, return the proposed test and predictions marked untested.

Prefer empirical evidence over static reasoning: analyze available data, run actual code paths, and use focused experiments in scratch. Before paid experiments, state the spend and prove the setup with the smallest paid run. Respect consent and budget limits.

Run a simple test inline. Test the deciding predictions against the real system, including every failure case from synthesis that could change the choice.
{{if:skill:design-by-experiment}}
For competing designs, load `design-by-experiment` to set up and score one comparison, not a second run.
{{else}}
Compare alternatives on identical workloads, conditions and criteria fixed before testing.
{{end}}
{{if:web&workflow&skill:workflow-authoring&bash&read&list}}
For substantial competing prototypes after Discover, run the comparison in a workflow instead of inline when project rules permit. Use the synthesis model selection rule for independent evaluation. Require the evaluator to challenge assumptions, check comparability and inspect measured results, not vote on proposals. Wait for and check its evidence before deciding. Recover incomplete comparisons as for synthesis or report the gap.
{{end}}
{{if:web&workflow&skill:workflow-authoring&bash&read&list&!skill:design-by-experiment}}
Adapt the comparison pattern if `workflow-authoring` offers it.
{{end}}

Before recommending, check the proposed winner against every measured case. Report any case that reverses the choice, even in a short answer. State the condition, the observed difference and which alternative works there. If a required case fails, reject the proposal or revise and retest it. Never carry a recommendation from synthesis past contrary measurements.

If a gap could change the decision or a failure remains unexplained, reopen only that question. Use Targeted for a specific unknown or fresh Discover angles for missing outside ideas when web access is permitted. Read the revised synthesis and retest the affected cases. If blocked, state what remains undecided. Report what was measured, under which conditions and what it rules out. Do not generalize beyond those conditions.

## High-risk domains

Security, payments, cryptography, migrations, and privacy always need primary documentation (library docs, maintainer guidance, OWASP for security topics). Record a confirmed claim's source beside the claim. When a source contradicts a claim or a referenced version has breaking changes, research a valid shape instead of carrying the claim forward. A best practice from those sources is a candidate constraint: it enters the work only when the design or the codebase cites it and the selected remedy is the simplest feature-complete shape. An authoritative recommendation alone does not justify new tasks, guards, layers, or scenarios.

## Stopping and reporting

Stop when every subquestion is answered or explicitly unresolved and another source would not proportionately change the decision. Return findings by subquestion, citations, contradictions and resolutions, explicit gaps, and the direct answer.

If sources are unavailable, conflicting without a deciding authority, or outside the permitted boundary, return the exact gap and cheapest next evidence.