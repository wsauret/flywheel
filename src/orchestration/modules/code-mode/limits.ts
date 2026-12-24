/** Every bound one Code Mode invocation runs under. The host owns time,
 *  results, and previews; the guest receives only the bounds it enforces
 *  itself. The heap budget is a sampled soft budget on the growth of the
 *  Worker's heap past the baseline that the guest takes when it starts and
 *  after each reset, not an allocation cap. */
export interface CodeModeLimits {
  /** The host deadline. A script's `timeout_ms` option can only shorten it. */
  readonly timeoutMs: number
  readonly maxToolCalls: number
  readonly maxAggregateResultBytes: number
  readonly maxHeapDeltaBytes: number
  readonly heapSampleMs: number
  readonly maxLogBytes: number
  /** UTF-8 bytes of whole `text()` items that one run keeps, one byte per item included. */
  readonly maxTextBytes: number
  readonly maxNestedPreviewBytes: number
  readonly logFlushIntervalMs: number
  /** The estimated tokens of result text the model receives when the script sets no `max_output_tokens`. */
  readonly defaultOutputTokens: number
  /** The most estimated tokens of result text that a script's `max_output_tokens` can ask for. */
  readonly maxOutputTokens: number
  /** The estimated tokens of diagnostics (the error, the warnings, and the failed, completed and running calls) that
   *  a result keeps beside its output budget. */
  readonly maxDiagnosticTokens: number
}

export const CODE_MODE_LIMITS: CodeModeLimits = Object.freeze({
  timeoutMs: 300_000,
  maxToolCalls: 50,
  maxAggregateResultBytes: 50 * 1024 * 1024,
  maxHeapDeltaBytes: 512 * 1024 * 1024,
  heapSampleMs: 25,
  maxLogBytes: 50 * 1024,
  // The saved full output keeps what the result cuts, so it holds far more
  // than any result shows; the host keeps it in memory until the result settles.
  maxTextBytes: 8 * 1024 * 1024,
  maxNestedPreviewBytes: 50 * 1024,
  logFlushIntervalMs: 50,
  defaultOutputTokens: 10_000,
  // The `code` result is exempt from the per-result output cap, because it
  // applies its own budget, so this is the most one script can put into
  // context: about 100 KB of text. The turn's aggregate budget still applies.
  maxOutputTokens: 25_000,
  // About 8 KB: a long error message, the failed call, the last ten calls that
  // ran, and the names of every running call that the tool-call limit allows.
  maxDiagnosticTokens: 2_000,
})
