import { describe, expect, it } from "vitest";
import { countShellCommands } from "../../src/runner/shell-count.js";

describe("countShellCommands", () => {
  it("splits on &&, |, ; outside quotes", () => {
    expect(countShellCommands("cd a && ls | wc -l; echo 'x;y'")).toBe(4);
  });
  it("counts a heredoc as one command", () => {
    expect(countShellCommands("python - <<'EOF'\nprint(1)\nEOF")).toBe(1);
  });
  it("does not split heredoc body containing operators, and counts what follows", () => {
    expect(countShellCommands("cat <<EOF && echo hi\na && b; c | d\nEOF\nls")).toBe(3);
  });
  it("supports <<- with tab-indented terminator and quoted delimiters", () => {
    expect(countShellCommands('cat <<-"END"\n\tx; y\n\tEND\npwd')).toBe(2);
  });
  it("returns 0 for empty or blank input", () => {
    expect(countShellCommands("")).toBe(0);
    expect(countShellCommands("  \n ; ")).toBe(0);
  });
  it("splits on || and newlines", () => {
    expect(countShellCommands("a || b\nc\n\nd")).toBe(4);
  });
  it("ignores operators inside double quotes and escaped characters", () => {
    expect(countShellCommands(String.raw`echo "a && b | c"; echo a\;b`)).toBe(2);
  });
  it("does not split on a single & used in redirections", () => {
    expect(countShellCommands("cmd 2>&1 | tee x")).toBe(2);
  });
  it("handles an unterminated quote without throwing", () => {
    expect(countShellCommands("echo 'abc; def")).toBe(1);
  });
});
