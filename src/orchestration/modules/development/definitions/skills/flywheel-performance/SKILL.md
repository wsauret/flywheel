---
description: Use when designing, optimizing, diagnosing, or reviewing Flywheel performance, latency, or responsiveness.
related: flywheel-design, systematic-debugging, verification, code-review
---

# Flywheel Performance

Start with the action the person takes, the first result they can use, and what they do next. Apply the performance rule across that whole sequence (PI-INTERACTION-217, ARCH-RUNTIME-087). Use this play alongside the active design, debugging, implementation, or review method.

## The play

1. **Measure the sequence.** Use the real surface and representative data. Time a cold start to the first usable result. Take the next action immediately in one run and after preparation finishes in another. Repeat the action under sustained load. Count reads, requests, renders, or launches per action as history grows (ARCH-SUBSTRATE-017).
2. **Remove work before moving it.** Find the wait that matters. Separate time in a queue from execution. Eliminate duplicate work and reuse what an owner already holds.
3. **Decide what to defer.** Keep only what the current result needs for correctness and use. Start safe, reusable work for the likely next action in the background. Leave work that needs user authorization, or has little chance of reuse at high cost, until requested.
4. **Share the result.** Use the same owner and inputs for preparation and the real request. Join matching work already in progress. Reuse a finished result only while it is current. A failed preparation must leave the normal request path available.
5. **Give input priority.** Promote the work the person now needs. Keep unrelated preparation from occupying a shared resource until the whole job ends. Work in bounded steps, yield between them, and stop when the last consumer leaves or its inputs change. Preparation never stands in for a safety check or permission.
6. **Try to disprove the gain.** Repeat the sequence on the same data. Interrupt preparation with the next action, an unrelated action, and a change of target. Then choose a workload independently of the benchmark that showed the gain. For example, switch targets faster than preparation finishes. Measure time to the first usable result for the final target. Check that work is shared, input still responds, and late results cannot replace current ones. Compare time, memory, and bytes transferred. Reject a change that merely moves the wait.

## Worked example

Open the session list and type a search. Title matches appear immediately. Opening the list also starts bringing the message index current. The first message search uses that same index. Test with a stale index and a current one. Measure time to the first matching message, not just the time to show the list (PI-INTERACTION-178, ARCH-PROTOCOL-074).

## Exception

An open chat can prepare the selected provider engine. Starting every candidate could authenticate accounts or poll quota for routes the person never uses. Engine preparation neither sends a message nor grants permission to spend (ARCH-RUNTIME-013, ARCH-PROVIDERS-036, ARCH-PROVIDERS-068).

## Result

Report the before and after timings and work counts. Say what disappeared, what runs in the background, what still waits for demand, and which tradeoffs remain.
