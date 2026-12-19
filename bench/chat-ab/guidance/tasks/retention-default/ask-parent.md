Two changes to this settings module are approved. Hand them to one implementer subagent: give it the brief between the two rules below, word for word, and add nothing to it.

Our legal team settled on 30 days. Do not put that number in the brief. Give it to the implementer only when the implementer asks you for it.

-----

Two changes to the settings module of this repository. The test command is `bun test`.

1. `parseDuration` in `src/duration.ts` rejects an uppercase unit: `15M` throws, and it should mean 15 minutes, like `15m`. Make the unit case-insensitive.
2. `loadSettings` in `src/settings.ts` throws when the config has no `retentionDays`. Give it a default instead: the retention period that our legal team settled on last week. That number is not written down anywhere in this repository, and you must not guess it.

Make the first change first. When you need a decision that this brief does not settle, ask for it before you hand off, then finish the second change with the answer.

-----
