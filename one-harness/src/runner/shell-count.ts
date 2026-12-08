/**
 * Approximate count of shell commands in one bash invocation: split on `&&`, `||`, `;`, `|` and
 * newlines outside quotes and outside heredoc bodies. A heredoc counts as part of its command.
 *
 * Known limitations: a single `&` (background) does not split; `|&`, `$(...)`, backticks, subshells
 * `( ... )`, brace groups and `case` / `;;` constructs are not parsed (commands inside `$(...)` are not
 * counted separately).
 */
export function countShellCommands(cmd: string): number {
  let count = 0;
  let hasContent = false;
  let pending: { delim: string; stripTabs: boolean }[] = [];
  const n = cmd.length;
  let i = 0;

  const flush = () => {
    if (hasContent) count++;
    hasContent = false;
  };

  while (i < n) {
    const c = cmd[i]!;
    if (c === "\\") {
      hasContent = true;
      i += 2;
    } else if (c === "'") {
      hasContent = true;
      const end = cmd.indexOf("'", i + 1);
      i = end === -1 ? n : end + 1;
    } else if (c === '"') {
      hasContent = true;
      i++;
      while (i < n && cmd[i] !== '"') i += cmd[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "#" && (i === 0 || /\s|[;&|]/.test(cmd[i - 1]!))) {
      while (i < n && cmd[i] !== "\n") i++;
    } else if (c === "<" && cmd[i + 1] === "<" && cmd[i + 2] !== "<" && cmd[i + 2] !== "(") {
      hasContent = true;
      i += 2;
      const stripTabs = cmd[i] === "-";
      if (stripTabs) i++;
      while (cmd[i] === " " || cmd[i] === "\t") i++;
      let delim = "";
      while (i < n && !/[\s;&|<>()]/.test(cmd[i]!)) {
        const ch = cmd[i]!;
        if (ch === "'" || ch === '"') {
          const end = cmd.indexOf(ch, i + 1);
          const stop = end === -1 ? n : end;
          delim += cmd.slice(i + 1, stop);
          i = stop + 1;
        } else if (ch === "\\") {
          delim += cmd[i + 1] ?? "";
          i += 2;
        } else {
          delim += ch;
          i++;
        }
      }
      pending.push({ delim, stripTabs });
    } else if (c === "\n") {
      flush();
      i++;
      // Skip heredoc bodies that started on the line that just ended.
      for (const h of pending) {
        while (i < n) {
          let eol = cmd.indexOf("\n", i);
          if (eol === -1) eol = n;
          let line = cmd.slice(i, eol);
          i = Math.min(eol + 1, n);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          if ((h.stripTabs ? line.replace(/^\t+/, "") : line) === h.delim) break;
        }
      }
      pending = [];
    } else if (c === ";") {
      flush();
      i++;
    } else if (c === "&" && cmd[i + 1] === "&") {
      flush();
      i += 2;
    } else if (c === "|") {
      flush();
      i += cmd[i + 1] === "|" ? 2 : 1;
    } else {
      if (!/\s/.test(c)) hasContent = true;
      i++;
    }
  }
  flush();
  return count;
}
