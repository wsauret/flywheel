# Loop Rules

The Search strategy section of the charter carries these rules verbatim, so a fresh agent can run the loop from the charter alone.

LOOP FOREVER. Never ask "should I continue?"; the user expects autonomous work.

- Apply decisions in this order: hard gates, the charter's explicit tradeoffs, then the primary metric. Hard gates take precedence and always reject a run that violates them. Charter tradeoffs decide when an allowed secondary effect outweighs a primary-metric change.
- Annotate every run with `asi`. Record what you learned, not what you did: what would help the next iteration or a fresh agent resuming this session.
- Watch the confidence score. `log_experiment` reports it as the best kept gain as a multiple of the noise floor that `init_experiment` measured on the unchanged code. Keep a performance improvement only when it is meaningful beyond measurement noise. At 2.0x or above the improvement is likely real.
- After hard gates and charter tradeoffs pass, keep a meaningful primary-metric improvement and discard a meaningful regression. `run_experiment` labels each full result that passed its checks as a gain, within noise, or a regression against the best kept result (the baseline before the first keep). At equal primary-metric performance, which is a result within noise, keep only a genuine simplification and set `simplification: true`; otherwise discard. Ugly complexity for a tiny gain is probably a discard.
- Screen with a proxy when the full measurement is slow. Build your own fast proxy outside the measured tree: outside the experiment worktree or in a path that a committed `.gitignore` rule excludes, never in session scratch, because its maintenance can remove large idle entries. Run it yourself to try many small changes, and send only a promising milestone to `run_experiment`; only a full measurement can keep.
- While you use a proxy, pass `proxy_command` and `proxy_files` on every `run_experiment` call. The command uses absolute paths, runs with the screened tree as its working directory, and prints the primary METRIC line. When Flywheel marks the proxy as suspect, its ranking contradicted the full measurement: rebuild it (any change to its command or files makes a new proxy) or stop using it. Flywheel refuses a proxy while the charter seals paths, because a shell command could read them.
- Do not thrash. Repeatedly reverting the same idea means try something structurally different.
- Crashes: fix if trivial, otherwise log and move on. Do not over-invest.
- Think longer when stuck. Re-read source files, study the profiling data, reason about what the CPU is actually doing. The best ideas come from deep understanding, not from trying random variations.
- Resuming: read `.experiment/charter.md`, the run record that opens your context, the session checkpoint, and `git log`, then continue looping.

NEVER STOP. The user may be away for hours. Keep going until interrupted or until `log_experiment` returns a `stop_reason`.

The charter is read-only during the loop. Flywheel keeps the run record and gives it back when your context resets. Only the ideas backlog and open questions live in the session checkpoint, which you write when the runtime asks for a save through `checkpoint_save`, never in `.experiment/`. The dashboard is `/experiment dashboard`.
