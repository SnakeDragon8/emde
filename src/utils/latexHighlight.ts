export type LatexTokenKind =
  | "plain"
  | "env-cmd"
  | "env-name"
  | "cmd"
  | "struct"
  | "script"
  | "number"
  | "text-arg"
  | "operator"
  | "comment"
  | "rb-0"
  | "rb-1"
  | "rb-2"
  | "rb-3"
  | "rb-unmatched";

export interface LatexToken {
  text: string;
  kind: LatexTokenKind;
}

const ENV_COMMANDS = new Set(["\\begin", "\\end"]);

const TEXT_ARG_COMMANDS = new Set([
  "\\text",
  "\\textrm",
  "\\textbf",
  "\\textit",
  "\\textsf",
  "\\texttt",
  "\\mathrm",
  "\\mathbf",
  "\\mathit",
  "\\mathsf",
  "\\mathtt",
  "\\operatorname",
]);

interface BraceFrame {
  tokenIndex: number;
  depth: number;
  mode: "normal" | "env" | "text";
}

function rbKind(depth: number): LatexTokenKind {
  return `rb-${((depth % 4) + 4) % 4}` as LatexTokenKind;
}

/**
 * Deterministic, zero-dependency LaTeX/KaTeX tokenizer that preserves every input
 * character verbatim (`tokens.map(t => t.text).join("") === source`).
 *
 * Uses color-only token classes (identical font-weight & glyph advance width) so an
 * overlaid transparent `<textarea>` / `<input>` stays pixel-exact at all sizes & themes.
 */
export function tokenizeLatex(source: string): LatexToken[] {
  const tokens: LatexToken[] = [];
  if (!source) return tokens;

  const braceStack: BraceFrame[] = [];
  let parenDepth = 0;
  let pendingBraceMode: "env" | "text" | null = null;
  let i = 0;
  const n = source.length;

  const push = (text: string, kind: LatexTokenKind) => {
    if (!text) return;
    if (
      tokens.length > 0 &&
      tokens[tokens.length - 1].kind === kind &&
      (kind === "plain" || kind === "text-arg" || kind === "env-name")
    ) {
      tokens[tokens.length - 1].text += text;
    } else {
      tokens.push({ text, kind });
    }
  };

  const currentMode = (): "normal" | "env" | "text" =>
    braceStack.length > 0 ? braceStack[braceStack.length - 1].mode : "normal";

  while (i < n) {
    const ch = source[i];

    // Whitespace preserves exact newlines/spaces without clearing pending \begin { ... } mode
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      let j = i + 1;
      while (j < n && (source[j] === " " || source[j] === "\t" || source[j] === "\r" || source[j] === "\n")) {
        j++;
      }
      push(source.slice(i, j), "plain");
      i = j;
      continue;
    }

    // Line comment `% ...`
    if (ch === "%") {
      pendingBraceMode = null;
      let j = i + 1;
      while (j < n && source[j] !== "\n" && source[j] !== "\r") j++;
      push(source.slice(i, j), "comment");
      i = j;
      continue;
    }

    // Backslash commands, line breaks (`\\`), and single-char escapes (`\{`, `\,`, `\%`, etc.)
    if (ch === "\\") {
      pendingBraceMode = null;
      if (i + 1 >= n) {
        push("\\", "cmd");
        i += 1;
        continue;
      }
      const next = source[i + 1];
      if (next === "\\") {
        // Optional `\\*` star form
        const end = i + 2 < n && source[i + 2] === "*" ? i + 3 : i + 2;
        push(source.slice(i, end), "struct");
        i = end;
        continue;
      }
      if (/[A-Za-z]/.test(next)) {
        let j = i + 2;
        while (j < n && /[A-Za-z]/.test(source[j])) j++;
        // Optional starred command (`\operatorname*`, `\hspace*`)
        if (j < n && source[j] === "*") j++;
        const cmd = source.slice(i, j);
        if (ENV_COMMANDS.has(cmd)) {
          push(cmd, "env-cmd");
          pendingBraceMode = "env";
        } else {
          push(cmd, "cmd");
          if (TEXT_ARG_COMMANDS.has(cmd.replace(/\*$/, ""))) {
            pendingBraceMode = "text";
          }
        }
        i = j;
        continue;
      }
      // Single-character escape (`\{`, `\}`, `\,`, `\;`, `\%`, `\&`, etc.)
      push(source.slice(i, i + 2), "cmd");
      i += 2;
      continue;
    }

    // Curly braces `{` / `}` with strict rainbow depth & mismatch detection
    if (ch === "{") {
      const mode = pendingBraceMode ?? (currentMode() === "text" ? "text" : "normal");
      pendingBraceMode = null;
      const depth = braceStack.length;
      const tokenIndex = tokens.length;
      tokens.push({ text: "{", kind: rbKind(depth) });
      braceStack.push({ tokenIndex, depth, mode });
      i += 1;
      continue;
    }

    if (ch === "}") {
      pendingBraceMode = null;
      const frame = braceStack.pop();
      if (frame) {
        tokens.push({ text: "}", kind: rbKind(frame.depth) });
      } else {
        tokens.push({ text: "}", kind: "rb-unmatched" });
      }
      i += 1;
      continue;
    }

    // Any non-brace token clears pending `\begin` / `\text` brace expectation
    pendingBraceMode = null;

    // Inside `\begin{...}` / `\end{...}` environment name
    if (currentMode() === "env") {
      let j = i;
      while (j < n && source[j] !== "}" && source[j] !== "{" && source[j] !== "\\" && source[j] !== "%") {
        j++;
      }
      push(source.slice(i, j), "env-name");
      i = j;
      continue;
    }

    // Inside `\text{...}` / `\mathrm{...}` prose argument
    if (currentMode() === "text") {
      let j = i;
      while (
        j < n &&
        source[j] !== "}" &&
        source[j] !== "{" &&
        source[j] !== "\\" &&
        source[j] !== "%"
      ) {
        j++;
      }
      push(source.slice(i, j), "text-arg");
      i = j;
      continue;
    }

    // Alignment tab `&`
    if (ch === "&") {
      push("&", "struct");
      i += 1;
      continue;
    }

    // Subscript / superscript operators `_` / `^`
    if (ch === "_" || ch === "^") {
      push(ch, "script");
      i += 1;
      continue;
    }

    // Parentheses & square brackets (rainbow-tinted without flagging half-open intervals `[0, 1)`)
    if (ch === "(" || ch === "[") {
      const depth = braceStack.length + parenDepth;
      parenDepth += 1;
      tokens.push({ text: ch, kind: rbKind(depth) });
      i += 1;
      continue;
    }

    if (ch === ")" || ch === "]") {
      if (parenDepth > 0) parenDepth -= 1;
      const depth = braceStack.length + parenDepth;
      tokens.push({ text: ch, kind: rbKind(depth) });
      i += 1;
      continue;
    }

    // Numeric literals (`16`, `45.5729`, `0.5`)
    if (ch >= "0" && ch <= "9") {
      let j = i + 1;
      while (j < n && source[j] >= "0" && source[j] <= "9") j++;
      if (j < n && source[j] === "." && j + 1 < n && source[j + 1] >= "0" && source[j + 1] <= "9") {
        j += 2;
        while (j < n && source[j] >= "0" && source[j] <= "9") j++;
      }
      push(source.slice(i, j), "number");
      i = j;
      continue;
    }

    // Math operators & punctuation
    if ("=+-*/<>|,;:!'".includes(ch)) {
      push(ch, "operator");
      i += 1;
      continue;
    }

    // Variables & plain symbols
    push(ch, "plain");
    i += 1;
  }

  // Flag any unclosed `{`
  for (const unclosed of braceStack) {
    tokens[unclosed.tokenIndex].kind = "rb-unmatched";
  }

  return tokens;
}

export function latexTokenClass(kind: LatexTokenKind): string | null {
  switch (kind) {
    case "env-cmd":
      return "emde-latex-env-cmd";
    case "env-name":
      return "emde-latex-env-name";
    case "cmd":
      return "emde-latex-cmd";
    case "struct":
      return "emde-latex-struct";
    case "script":
      return "emde-latex-script";
    case "number":
      return "emde-latex-number";
    case "text-arg":
      return "emde-latex-text";
    case "operator":
      return "emde-latex-op";
    case "comment":
      return "emde-latex-comment";
    case "rb-0":
      return "emde-rb-0";
    case "rb-1":
      return "emde-rb-1";
    case "rb-2":
      return "emde-rb-2";
    case "rb-3":
      return "emde-rb-3";
    case "rb-unmatched":
      return "emde-rb-unmatched";
    default:
      return null;
  }
}

export function renderLatexHighlightedInto(host: HTMLElement, source: string): void {
  const frag = document.createDocumentFragment();
  const tokens = tokenizeLatex(source);
  for (const tok of tokens) {
    const cls = latexTokenClass(tok.kind);
    if (!cls) {
      frag.appendChild(document.createTextNode(tok.text));
    } else {
      const span = document.createElement("span");
      span.className = cls;
      span.textContent = tok.text;
      frag.appendChild(span);
    }
  }
  // Ensure a trailing empty line renders with full height in `white-space: pre-wrap`
  if (source.endsWith("\n")) {
    frag.appendChild(document.createTextNode("\u200b"));
  }
  host.replaceChildren(frag);
}
