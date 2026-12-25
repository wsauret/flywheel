import { ContainedPathError } from "./descriptor-directory-contract.js";

/** The error of a failed contained operation: a `ContainedPathError` when a link or a non-directory holds part of the
 *  path. It keeps the system error's code and names no path. */
export function escapeFailure(err: unknown, stage?: string): Error {
  const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
  const errno = typeof err === "object" && err !== null && "errno" in err ? err.errno : undefined;
  const operation = typeof err === "object" && err !== null && "operation" in err ? err.operation : undefined;
  const flags = typeof err === "object" && err !== null && "flags" in err ? err.flags : undefined;
  const diagnostic = [
    `code=${String(code ?? "unknown")}`,
    ...(typeof errno === "number" ? [`errno=${errno}`] : []),
    ...(typeof operation === "string" ? [`operation=${operation}`] : []),
    ...(typeof flags === "number" ? [`flags=${flags}`] : []),
    ...(stage ? [`stage=${stage}`] : []),
  ].join(", ");
  const fields = { code, errno, operation, flags, stage };
  if (code === "ELOOP" || code === "ENOTDIR" || code === "EISDIR") {
    return Object.assign(
      new ContainedPathError(`the operation escapes its trusted root: a symlink or non-directory holds part of its path (${diagnostic})`, { cause: err }),
      fields,
    );
  }
  return Object.assign(new Error(`the contained operation cannot open part of its path (${diagnostic})`, { cause: err }), fields);
}

export function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}
