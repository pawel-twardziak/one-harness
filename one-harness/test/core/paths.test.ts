import { it, expect } from "vitest";
import { toShellPath } from "../../src/core/paths.js";

it("converts windows paths", () => {
  expect(toShellPath("C:\\Users\\a b\\x")).toBe("/c/Users/a b/x");
});
it("keeps posix paths", () => {
  expect(toShellPath("/c/a/b")).toBe("/c/a/b");
});
