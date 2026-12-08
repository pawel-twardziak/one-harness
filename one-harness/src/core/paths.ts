/** Converts a Windows path (C:\a b\c) to Git Bash form (/c/a b/c). POSIX paths pass through. */
export function toShellPath(winPath: string): string {
  const m = /^([A-Za-z]):[\\/]?(.*)$/.exec(winPath);
  if (!m) return winPath.replace(/\\/g, "/");
  const rest = m[2].replace(/\\/g, "/");
  return `/${m[1].toLowerCase()}${rest ? "/" + rest : ""}`;
}
