import { execFileSync } from "node:child_process";

/** Converts a Windows path (C:\a b\c) to Git Bash form (/c/a b/c). POSIX paths pass through. */
export function toShellPath(winPath: string): string {
  const m = /^([A-Za-z]):[\\/]?(.*)$/.exec(winPath);
  if (!m) return winPath.replace(/\\/g, "/");
  const rest = m[2].replace(/\\/g, "/");
  return `/${m[1].toLowerCase()}${rest ? "/" + rest : ""}`;
}

/** Model-visible paths are Git Bash paths (/c/..., /tmp/...); convert them to Windows paths on win32. */
export function fromShellPath(p: string): string {
  if (process.platform !== "win32" || !p.startsWith("/")) return p;
  const m = /^\/([A-Za-z])(?:\/(.*))?$/.exec(p);
  if (m) return `${m[1].toUpperCase()}:/${m[2] ?? ""}`;
  try {
    return execFileSync("C:/Program Files/Git/usr/bin/cygpath.exe", ["-w", p], { encoding: "utf8" }).trim() || p;
  } catch { return p; }
}
