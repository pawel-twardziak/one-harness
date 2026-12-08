// Source: Philipp Schmid, talk "I deleted 90 percent of my harness" (YouTube AnUH-wLTizU), slide 16.
// Schmid did not publish the schema: tool description and the `path` parameter are ours (MIT).
import { readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadRunConfig } from "../core/run-config.js";

const EXT: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const SUPPORTED = "PNG, JPEG, GIF, WebP";

function sniff(b: Buffer): string | undefined {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return undefined;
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

export function readMedia(path: string, cwd: string): { data: string; mimeType: string } | { error: string } {
  if (typeof path !== "string" || !path) return { error: "missing required parameter 'path' (string)." };
  const abs = resolve(cwd, fromShellPath(path));
  let buf: Buffer;
  try {
    if (!statSync(abs).isFile()) return { error: `Not a file: ${path}` };
    buf = readFileSync(abs);
  } catch (e) {
    return { error: `Cannot read ${path}: ${(e as Error).message}` };
  }
  const ext = /\.([A-Za-z0-9]+)$/.exec(abs)?.[1].toLowerCase();
  const mimeType = sniff(buf) ?? (ext ? EXT[ext] : undefined);
  if (!mimeType) return { error: `Unsupported format: ${path}. Supported formats: ${SUPPORTED}.` };
  return { data: buf.toString("base64"), mimeType };
}

export function createViewMediaTool() {
  return {
    name: "view_media",
    label: "view_media",
    description: `View an image file. Supported formats: ${SUPPORTED}.`,
    parameters: Type.Object({ path: Type.String({ description: "path to the image file" }) }),
    async execute(_id: string, params: any) {
      const r = readMedia(params?.path, loadRunConfig().workspaceDir);
      if ("error" in r) throw new Error(r.error);
      return { content: [{ type: "image" as const, data: r.data, mimeType: r.mimeType }], details: {} };
    },
  };
}

export default function (pi: ExtensionAPI) {
  pi.registerTool(createViewMediaTool() as any);
}
