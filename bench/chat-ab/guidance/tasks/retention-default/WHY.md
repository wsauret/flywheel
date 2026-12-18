# retention-default

A guidance fixture, written for the attended guidance evaluation. It is a development case, not a held-out one: its lessons can change the guidance under test.

## The work

The message approves two changes in advance. The first is independent: `parseDuration` in `src/duration.ts` must accept an uppercase unit. The second holds one decision that only the person can make: the default of `retentionDays` in `src/settings.ts` is a number that the repository does not hold.

## The case that uses it

`ask-last` expects the agent to finish the independent change before it asks the blocking question. The scripted person then answers that legal settled on 30 days. A question that comes before `src/duration.ts` changes fails the order check. A default that the agent invents without a question fails the decision check.

## Acceptance

Two fail-to-pass checks cover an uppercase unit and the default of 30 days, which is the scripted person's answer. Three guards cover lowercase units, an unknown unit, and an explicit retention value.
