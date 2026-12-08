import { describe, expect, it } from "vitest";
import { runMounts, toWslPath, wslDocker } from "../../src/runner/docker.js";

describe("toWslPath", () => {
  it("maps a Windows path with spaces to /mnt/<drive>", () => {
    expect(toWslPath("C:\\Users\\a b\\x")).toBe("/mnt/c/Users/a b/x");
  });
  it("lower-cases the drive and accepts forward slashes", () => {
    expect(toWslPath("D:/p/q")).toBe("/mnt/d/p/q");
  });
  it("leaves a POSIX path unchanged", () => {
    expect(toWslPath("/already/posix")).toBe("/already/posix");
  });
});

describe("wslDocker", () => {
  it("runs docker in the Ubuntu-24.04 distro without a shell", () => {
    expect(wslDocker(["ps"])).toEqual({ command: "wsl.exe", args: ["-d", "Ubuntu-24.04", "--exec", "docker", "ps"] });
  });
});

describe("runMounts", () => {
  it("mounts the run dir, the code read-only and the whole Pi agent dir", () => {
    expect(runMounts("C:\\r\\runs\\id", "C:\\r", "C:\\Users\\t\\.pi\\agent")).toEqual([
      { host: "C:\\r\\runs\\id", container: "/oh-run" },
      { host: "C:\\r\\src", container: "/oh/src", readOnly: true },
      { host: "C:\\r\\models", container: "/oh/models", readOnly: true },
      { host: "C:\\r\\prompts", container: "/oh/prompts", readOnly: true },
      { host: "C:\\Users\\t\\.pi\\agent", container: "/root/.pi/agent" },
    ]);
  });
});
