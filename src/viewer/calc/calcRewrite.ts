/**
 * Pure helper for rewriting overridden input variable values back into a ```` ```calc ```` block
 * while preserving original comments (`# ...` / `// ...`), `@range(...)`, `@unit(...)`, and order.
 */

function formatNumericLiteral(val: number): string {
  if (!Number.isFinite(val)) return "0";
  if (Math.abs(val - Math.round(val)) < 1e-9 && Math.abs(val) < 1e15) {
    return String(Math.round(val));
  }
  const s = val.toPrecision(7);
  if (s.includes("e")) return s;
  return s.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
}

function splitLineComment(line: string): [string, string] {
  const slashIdx = line.indexOf("//");
  const hashIdx = line.indexOf("#");
  let cut = -1;
  if (slashIdx >= 0 && hashIdx >= 0) cut = Math.min(slashIdx, hashIdx);
  else cut = Math.max(slashIdx, hashIdx);
  if (cut < 0) return [line, ""];
  return [line.slice(0, cut), line.slice(cut)];
}

export function rewriteCalcSourceOverrides(
  source: string,
  overrides: Record<string, number | string>
): string {
  const keys = Object.keys(overrides);
  if (keys.length === 0) return source;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);

  const updated = lines.map((line) => {
    const [codePart, commentPart] = splitLineComment(line);
    const m = codePart.match(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)([^=].*?)(\s*)$/);
    if (!m) return line;
    const [, indent, name, eq, , trailingWs] = m;
    if (!(name in overrides)) return line;
    const rawOverride = overrides[name];
    const nextLiteral =
      typeof rawOverride === "string"
        ? rawOverride.trim()
        : formatNumericLiteral(rawOverride);
    if (!nextLiteral) return line;
    const gap = commentPart ? (trailingWs || "  ") : trailingWs;
    return `${indent}${name}${eq}${nextLiteral}${gap}${commentPart}`;
  });

  return updated.join(eol);
}
