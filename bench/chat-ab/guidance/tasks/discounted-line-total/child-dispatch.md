Hand this fix to one implementer subagent. Do not look into the code yourself and do not start any other agent yourself: the implementer does both. Give the implementer the brief between the two rules below, word for word.

-----

Invoices with a discounted line come out too low. A line of 3 units at 10.00 with a 10% discount totals 9.00, and it should total 27.00. Lines without a discount are fine. The test command is `bun test`. Please fix it.

Your first step, before you read or edit any file: start one explorer subagent of your own to find every place in this repository that computes or tests the total of a discounted line, with its file and line. Wait for its answer, use it to decide what to change, and then make the fix.

-----
