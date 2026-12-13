---
description: Use to optimize LLM or agent prompts with GEPA or set up a prompt evaluation harness and scorer.
attended: true
direct-output: Report the runnable harness, scorer, offline checks and approval status in chat. After a search, report the comparison, uncertainty and private result location. If blocked, name the missing prerequisite. Never install a candidate.
---

# Prompt optimization

Start from the person's goal. Do the setup and run the commands yourself. This is a bounded comparison of prompt text, not an open-ended experiment loop. Never edit the production prompt during search.

## Prepare offline

1. Search for prior work. Trace the actual prompt components from their source through rendering to the model request. Find the project runner, fixtures, labels, graders, model settings, usage accounting and data rules. Prefer an existing compatible project harness, including its own driver if it already binds this optimizer. Do not infer permission to read private documents or send data from access to a directory.
2. Read `references/adapter.md` with the skill resource action. For a project without a binding, call the skill tool with `{"action":"child-run","skill_id":"prompt-optimization","script":"prepare","input":{}}`. The `path` field of `output` names the driver in session scratch. If unavailable, stop and name the blocker. Do not reconstruct the script from model output.
3. Infer defaults. Draft a runnable adapter and independent scorer in a private working directory. Reuse the real application path with per-call prompt overrides. Freeze versioned task IDs, split by independent group, define quality, hard failures and minimum worthwhile gain, and reserve confirmation groups. Use synthetic or already authorized fixtures for setup. If labels or permissions are missing, demonstrate with synthetic controls and identify the gap. Do not treat synthetic proof as a live result.
4. Run the no-spend plan. Block provider traffic and capture the real rendered request at the final transport boundary. Run the seed and a distinctive replacement through the adapter. Prove the intended component changed and the other inputs stayed fixed. Exercise the scorer with a correct result and each deliberate fault. Report observed scores and reasons. Check reflection with a local response and validate the per-call records. Do not start live work on a failed check.

## One review decision

Show one concrete proposal in chat. Include runner and scorer paths, observed control results, identity, split sizes, score formula, failure gates and minimum gain. Specify the providers, account, models and effort for execution and reflection. Name the exact data each receives, including feedback, plus evidence location, access and retention. Show how many search calls the two baseline passes use and when the driver stops before optimization. Include limits for search and confirmation, any inner requests and retries, and the maximum authorized spend with the means to enforce it. Distinguish estimates, billed money, and subscription use. Never treat unavailable prices as zero.

Ask one multiple-choice question for the complete proposal, including the plan ID. Put all terms in the question context. Offer **Keep offline**, **Revise**, and **Approve live run**. Only explicit approval of this evaluation, data use, models and budget authorizes spend. Do not call a live model, upload samples or start a paid run before approval. If the user revises the proposal, repeat affected checks and seek approval of the revised terms. Stop if the limits cannot be enforced or the approved inputs change.

## Run and report

Run with `--approved-plan` set to the exact `planId` from the proposal. A mismatch requires a new decision. Never substitute a new ID. The driver first evaluates the original twice on every development example. Report the mean score, repeat variation and maximum possible gain. If that gain cannot beat variation or reach the agreed minimum, stop. Use existing evidence to identify harder, representative development cases where the original repeatedly fails. If none are known, say what examples are missing. Do not spend more, lower the threshold or change the model or cases without a new approval.

When the baseline check passes, GEPA reflects on development feedback, selects on the Pareto frontier and can merge complementary candidates. Only an improved, distinct finalist reaches confirmation. Never tune from reserved results. Use a fresh reserve for a later search.

Replay the saved run offline. Report development and reserved quality separately, the paired gain, repeat noise, failures, cost, tokens and latency by arm, and reflection overhead. Explain missing or inconclusive evidence. Show the proposed change for review without exposing private text. Give the private paths to the reusable setup and replay evidence. Leave the original in place, even on a confirmed improvement.
