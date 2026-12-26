import type { HexAnalysisOverrides } from "@/types/emde";

/**
 * Pure directive header rewriter for ```` ```hex ```` blocks.
 * Updates or inserts `# endian:`, `# bind:`, and `# verify:` lines while preserving
 * existing `# fields:`, `# file:`, user comments, and the raw hex payload verbatim.
 */
export function rewriteHexBlockHeader(
  rawCode: string,
  overrides: HexAnalysisOverrides
): string {
  const lines = rawCode.split(/\r?\n/);
  const out: string[] = [];

  let endianWritten = false;
  let verifyWritten = false;
  let bindWritten = false;

  const desiredEndian = overrides.endian
    ? `# endian: ${overrides.endian === "big" ? "be" : "le"}`
    : null;

  const desiredVerify =
    overrides.verifyAlgorithm && overrides.verifyAlgorithm.trim()
      ? [
          `# verify: ${overrides.verifyAlgorithm.trim()}`,
          overrides.verifyRange ? `range=${overrides.verifyRange.trim()}` : "",
          overrides.verifyTarget ? `target=${overrides.verifyTarget.trim()}` : "",
          overrides.verifyEndian
            ? `endian=${overrides.verifyEndian === "big" ? "be" : "le"}`
            : "",
        ]
          .filter(Boolean)
          .join(" ")
      : null;

  const buildBindLine = (existingLine?: string): string | null => {
    const structName = overrides.structName?.trim();
    if (!structName && !existingLine) return null;
    if (existingLine) {
      const m = existingLine.match(/^#\s*bind:\s*(.*)$/i);
      const body = m ? m[1].trim() : "";
      const fromMatch = body.match(/from\s*[:=]\s*([^,)\s]+)/i);
      const name =
        structName ||
        body
          .replace(/^struct\s+/i, "")
          .split(/[\s(,]/)[0]
          .trim();
      const opts: string[] = [];
      if (fromMatch) opts.push(`from: ${fromMatch[1]}`);
      if (overrides.endian) opts.push(`endian: ${overrides.endian === "big" ? "be" : "le"}`);
      if (typeof overrides.packed === "boolean") opts.push(`packed: ${overrides.packed}`);
      return opts.length > 0
        ? `# bind: struct ${name} (${opts.join(", ")})`
        : `# bind: struct ${name}`;
    }
    const opts: string[] = [];
    if (overrides.endian) opts.push(`endian: ${overrides.endian === "big" ? "be" : "le"}`);
    if (typeof overrides.packed === "boolean") opts.push(`packed: ${overrides.packed}`);
    return opts.length > 0
      ? `# bind: struct ${structName} (${opts.join(", ")})`
      : `# bind: struct ${structName}`;
  };

  let headerEndIdx = 0;
  while (headerEndIdx < lines.length) {
    const t = lines[headerEndIdx].trim();
    if (t === "" || t.startsWith("#")) {
      headerEndIdx += 1;
    } else {
      break;
    }
  }

  for (let i = 0; i < headerEndIdx; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/^#\s*endian\s*:/i.test(trimmed) && desiredEndian) {
      if (!endianWritten) {
        out.push(desiredEndian);
        endianWritten = true;
      }
      continue;
    }
    if (/^#\s*(verify|crc)\s*:/i.test(trimmed) && desiredVerify && !verifyWritten) {
      out.push(desiredVerify);
      verifyWritten = true;
      continue;
    }
    if (
      /^#\s*bind\s*:/i.test(trimmed) &&
      (overrides.structName !== undefined ||
        overrides.packed !== undefined ||
        overrides.endian !== undefined) &&
      !bindWritten
    ) {
      const rebuilt = buildBindLine(trimmed);
      if (rebuilt) {
        out.push(rebuilt);
        bindWritten = true;
        continue;
      }
    }
    out.push(line);
  }

  // Insert missing directive lines right before the payload
  const insertPos = out.length;
  const toInsert: string[] = [];
  if (desiredEndian && !endianWritten && !bindWritten) {
    toInsert.push(desiredEndian);
  }
  if ((overrides.structName || overrides.packed !== undefined) && !bindWritten) {
    const built = buildBindLine();
    if (built) toInsert.push(built);
  }
  if (desiredVerify && !verifyWritten) {
    toInsert.push(desiredVerify);
  }
  if (toInsert.length > 0) {
    out.splice(insertPos, 0, ...toInsert);
  }

  for (let i = headerEndIdx; i < lines.length; i++) {
    out.push(lines[i]);
  }

  return out.join("\n");
}
