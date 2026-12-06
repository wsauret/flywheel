/** Whether a canonical file path is outside the project's Flywheel state directory,
 * so that a recorded edit to it is the session's work and not Flywheel's own state.
 * Both paths are absolute, so this compares text and never resolves anything; it
 * compares a Windows drive path without case, as Windows does. Runtime callers
 * resolve the state directory's physical identity before calling. */
export function isSessionWorkFile(filePath: string, stateDirectory: string): boolean {
  const base = stateDirectory.replace(/[\\/]+$/, "")
  const fold = (value: string): string => (/^[A-Za-z]:/.test(base) ? value.toLowerCase() : value)
  if (fold(filePath) === fold(stateDirectory)) return false
  const inside = base !== ""
    && filePath.length > base.length + 1
    && /[\\/]/.test(filePath.charAt(base.length))
    && fold(filePath.slice(0, base.length)) === fold(base)
    && !/(^|[\\/])\.\.([\\/]|$)/.test(filePath.slice(base.length + 1))
  return !inside
}
