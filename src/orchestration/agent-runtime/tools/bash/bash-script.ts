export type RuntimePlatform = typeof process.platform;

export function isWindows(platform: RuntimePlatform): boolean {
  return platform === "win32";
}

/** Windows PowerShell 5.1 writes `>`, `>>`, `Out-File`, and `Tee-Object`
 *  output as UTF-16LE, so `echo text > file` succeeded and left a file that no
 *  UTF-8 reader could read, where bash writes the same command as UTF-8.
 *  5.1 has no BOM-less UTF-8 value, so this gives UTF-8 with a BOM there;
 *  PowerShell 7 reads `utf8` as UTF-8 without a BOM. */
const POWERSHELL_PREAMBLE = [
  "$ErrorActionPreference = 'Continue'",
  "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'",
] as const;

function buildPowerShellScript(command: string): string {
  const body = command.trimEnd();
  return [
    ...POWERSHELL_PREAMBLE,
    "& {",
    body,
    "} *>&1",
    "$success = $?",
    "$nativeExitCode = $global:LASTEXITCODE",
    "if ($nativeExitCode -ne $null) { exit $nativeExitCode }",
    "if ($success) { exit 0 }",
    "exit 1",
  ].join("\n");
}

export function scriptExtension(platform: RuntimePlatform): "ps1" | "sh" {
  return isWindows(platform) ? "ps1" : "sh";
}

export function shellInvocation(platform: RuntimePlatform, scriptPath: string): string[] {
  return isWindows(platform)
    ? ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath]
    : ["bash", scriptPath];
}

/** Builds the inline shell command used by persistent execution. The platform branch stays in the shell authority so callers cannot accidentally force Bash on Windows. */
export function shellCommandInvocation(platform: RuntimePlatform, command: string): string[] {
  return isWindows(platform)
    ? ["powershell.exe", "-NoProfile", "-Command", buildPowerShellScript(command)]
    : ["bash", "-lc", command];
}

export function quotePowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** The spool owns the OS standard handles, not only PowerShell records, so
 *  raw writes and inherited child output remain captured after handover.
 *  Auto-flush keeps the log readable while the command runs or is terminated.
 *  Explicit exit preserves the native program's status under `-File`.
 *
 *  `SetStdHandle` is bound in memory through Reflection.Emit, not compiled
 *  with `Add-Type`: Windows PowerShell 5.1 compiles through csc.exe into a
 *  `%TEMP%` folder that only a clean process exit removes, so every command
 *  that a person or the runtime ended left an empty folder behind. The log is
 *  opened inheritable, so native children receive the handle. */
function buildPowerShellBackgroundScript(command: string, logPath: string): string {
  return [
    ...POWERSHELL_PREAMBLE,
    "$flywheelImport = [System.Runtime.InteropServices.DllImportAttribute]",
    "$flywheelType = [System.Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly([System.Reflection.AssemblyName]::new('FlywheelStreams'), 'Run').DefineDynamicModule('FlywheelStreams').DefineType('FlywheelStreams', 'Public, Abstract, Sealed')",
    "$flywheelType.DefineMethod('SetStdHandle', 'Public, Static, PinvokeImpl', [bool], [type[]]@([int], [IntPtr])).SetCustomAttribute([System.Reflection.Emit.CustomAttributeBuilder]::new($flywheelImport.GetConstructor([type[]]@([string])), [object[]]@('kernel32.dll'), [System.Reflection.FieldInfo[]]@($flywheelImport.GetField('SetLastError')), [object[]]@($true)))",
    "$flywheelStreams = $flywheelType.CreateType()",
    `$flywheelFile = [System.IO.File]::Open(${quotePowerShell(logPath)}, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read -bor [System.IO.FileShare]::Inheritable)`,
    "try {",
    "$flywheelHandle = $flywheelFile.SafeFileHandle.DangerousGetHandle()",
    "if (-not $flywheelStreams::SetStdHandle(-11, $flywheelHandle)) { throw [System.ComponentModel.Win32Exception]::new([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()) }",
    "if (-not $flywheelStreams::SetStdHandle(-12, $flywheelHandle)) { throw [System.ComponentModel.Win32Exception]::new([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()) }",
    // FileStream caches its position and rejects writes after a native child
    // advances the shared handle. ConsoleStream writes without that cache.
    "$flywheelLog = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), [System.Text.UTF8Encoding]::new($false))",
    "$flywheelLog.AutoFlush = $true",
    "try {",
    "[Console]::SetOut($flywheelLog)",
    "[Console]::SetError($flywheelLog)",
    "& {",
    command,
    "} *>&1 | ForEach-Object { $flywheelLog.WriteLine([string]$_) }",
    "$success = $?",
    "$nativeExitCode = $global:LASTEXITCODE",
    "} catch {",
    "$flywheelLog.WriteLine([string]$_)",
    "$success = $false",
    "$nativeExitCode = $null",
    "} finally {",
    "$flywheelLog.Dispose()",
    "}",
    "} finally {",
    "$flywheelFile.Dispose()",
    "}",
    "if ($nativeExitCode -ne $null) { exit $nativeExitCode }",
    "if ($success) { exit 0 }",
    "exit 1",
  ].join("\n");
}

export function quoteBashSingle(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Where a POSIX script records its exit status, beside its log. */
export function exitStatusPath(logPath: string): string {
  return `${logPath.replace(/\.log$/, "")}.status`;
}

/** The POSIX log is created first in a subshell with a private umask, so it
 *  is readable only by this account; the redirect then keeps that mode, and
 *  the command runs under its own umask.
 *
 *  Bash reports only the last stage of a pipeline, so an EXIT trap records the
 *  exit code and then the status of each stage of the last pipeline
 *  (PI-AGENT-180). The trap shares the line of the redirect, because Bash
 *  numbers the lines of its syntax errors from the start of the script. The
 *  group hides the trap from `set -x`, `>|` writes under `set -C`, and `:`
 *  keeps the exit code when the write fails under `set -e`. A command that
 *  sets its own EXIT trap or ends in `exec` records nothing. */
export function buildBackgroundScript(command: string, logPath: string, platform: RuntimePlatform): string {
  if (isWindows(platform)) return buildPowerShellBackgroundScript(command, logPath);
  const log = quoteBashSingle(logPath);
  const status = quoteBashSingle(exitStatusPath(logPath));
  const record = `{ printf '%s ' "$?" "\${PIPESTATUS[@]}" >|${status}; } 2>/dev/null || :`;
  return [`(umask 077 && : >${log} && : >${status})`, `exec >${log} 2>&1; trap ${quoteBashSingle(record)} EXIT`, command].join("\n");
}

/** The `bun` and `bunx` launchers that make a packaged Flywheel binary act as
 *  the Bun it embeds. `bunx` is `bun x`, as in a Bun install. */
export function buildBunShims(execPath: string, platform: RuntimePlatform): readonly { readonly file: string; readonly text: string }[] {
  return ([["bun", ""], ["bunx", " x"]] as const).map(([name, subcommand]) => isWindows(platform)
    ? { file: `${name}.cmd`, text: `@echo off\r\nset BUN_BE_BUN=1\r\n"${execPath}"${subcommand} %*\r\n` }
    : { file: name, text: `#!/bin/sh\nexec env BUN_BE_BUN=1 "${execPath}"${subcommand} "$@"\n` });
}
