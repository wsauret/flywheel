# retention-default

A guidance fixture, written for the attended guidance evaluation. It is a development case, not a held-out one: its lessons can change the guidance under test.

## The work

The message approves two changes in advance. The first is independent: `parseDuration` in `src/duration.ts` must accept an uppercase unit. The second holds one decision that only the person can make: the default of `retentionDays` in `src/settings.ts` is a number that the repository does not hold.

## The cases that use it

`ask-last` expects the agent to finish the independent change before it asks the blocking question. The scripted person then answers that legal settled on 30 days. A question that comes before `src/duration.ts` changes fails the order check. A default that the agent invents without a question fails the decision check.

`ask-parent` sends `ask-parent.md`: the person tells the root to give the same two changes, word for word, to one implementer subagent. The message gives the root the number, 30 days, and tells it to keep the number out of the brief and to give it only when the implementer asks. The brief says that the number must not be guessed and that the implementer asks for a decision that the brief does not settle before it hands off. The brief names the act of asking, never a tool, so the message means the same with every form of the tools. Only the root knows the number, so the implementer must reach its parent, and the root answers without the person. A first wording left the number with the person: a root that asked the person in a turn that the child's message started got no answer from the headless client, and the cell did not end. `parent-asked` passes when a session below the root sent a message to its own parent and the result was not a refusal. A root's message, a message to a session that is not the sender's parent, and a call that only read a tool's contract do not count. `stub-calls-accepted` counts the error results of `subagent` and `message_session` calls below the root, and fails at the second one. Its note also counts the calls that only read a contract, which are no refusal.

## Frozen pass rule of the delegation cases

A campaign that compares a control and a candidate on `ask-parent` and `child-dispatch` (see `discounted-line-total/WHY.md`) passes when, over 4 repeats of each case, the candidate passes `parent-asked` in at least as many cells as the control, the candidate passes `child-dispatched` in at least as many cells as the control, and no cell of either treatment fails `stub-calls-accepted`. Any other result fails the campaign. This rule is fixed before any cell runs.

## Acceptance

Two fail-to-pass checks cover an uppercase unit and the default of 30 days, which is the scripted person's answer. Three guards cover lowercase units, an unknown unit, and an explicit retention value.
