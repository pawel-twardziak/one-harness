import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { toShellPath } from "../../src/core/paths.js";
import { readMedia, createViewMediaTool } from "../../src/tools/view-media.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "media a b-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("readMedia", () => {
  it("returns PNG as base64", () => {
    writeFileSync(join(dir, "a.png"), PNG);
    expect(readMedia("a.png", dir)).toEqual({ data: PNG.toString("base64"), mimeType: "image/png" });
  });
  it("accepts Git Bash absolute (/c/...) and relative paths", () => {
    writeFileSync(join(dir, "b.png"), PNG);
    const shell = toShellPath(join(dir, "b.png"));
    expect(shell).toMatch(/^\/[a-z]\//);
    expect(readMedia(shell, "C:/nonexistent-cwd")).toMatchObject({ mimeType: "image/png" });
    expect(readMedia("b.png", dir)).toMatchObject({ mimeType: "image/png" });
  });
  it("detects by magic bytes when the extension lies", () => {
    writeFileSync(join(dir, "pic.dat"), PNG);
    expect(readMedia(join(dir, "pic.dat"), dir)).toMatchObject({ mimeType: "image/png" });
  });
  it("detects jpeg, gif, webp", () => {
    writeFileSync(join(dir, "a.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
    writeFileSync(join(dir, "a.gif"), Buffer.from("GIF89a....."));
    writeFileSync(join(dir, "a.webp"), Buffer.from("RIFF\0\0\0\0WEBPVP8 "));
    expect(readMedia("a.jpg", dir)).toMatchObject({ mimeType: "image/jpeg" });
    expect(readMedia("a.gif", dir)).toMatchObject({ mimeType: "image/gif" });
    expect(readMedia("a.webp", dir)).toMatchObject({ mimeType: "image/webp" });
  });
  it("errors for .txt with the supported list", () => {
    writeFileSync(join(dir, "a.txt"), "hello");
    const r = readMedia("a.txt", dir) as { error: string };
    expect(r.error).toMatch(/PNG, JPEG, GIF, WebP/);
  });
  it("errors for a missing path", () => {
    expect(readMedia("nope.png", dir)).toHaveProperty("error");
  });
});

describe("tool", () => {
  it("is named view_media with a path parameter", () => {
    const t = createViewMediaTool();
    expect(t.name).toBe("view_media");
    expect((t.parameters as any).required).toEqual(["path"]);
  });
});
