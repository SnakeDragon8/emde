import type {
  AbiSpec,
  AnchorCheckResult,
  ContextLine,
  DiffHunk,
  DiffLine,
  InactiveRegion,
  MacroEvalResult,
  StructFieldLayout,
  StructLayout,
  SymbolLocation,
  SymbolPeekInfo,
  SymbolSummary,
  TextDiffResult,
} from "@/types/emde";

function normNewlines(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Deterministic 8-char hex hash for browser fallback anchor drift checks. */
export function shortHash(text: string): string {
  const norm = normNewlines(text).replace(/\n+$/, "");
  let h1 = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    h1 ^= norm.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0");
}

/** Simple LCS line diff producing grouped hunks identical in shape to Rust `similar`. */
export function computeDiffFallback(
  oldText: string,
  newText: string,
  contextLines = 2
): TextDiffResult {
  const aNorm = normNewlines(oldText);
  const bNorm = normNewlines(newText);
  if (aNorm === bNorm) {
    return { identical: true, added: 0, removed: 0, hunks: [] };
  }

  const a = aNorm.split("\n");
  const b = bNorm.split("\n");
  const m = a.length;
  const n = b.length;

  // DP table for LCS
  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const allLines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) {
      allLines.push({ kind: "equal", oldLine: i + 1, newLine: j + 1, text: a[i] });
      i++;
      j++;
    } else if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1][j])) {
      allLines.push({ kind: "insert", oldLine: null, newLine: j + 1, text: b[j] });
      added++;
      j++;
    } else {
      allLines.push({ kind: "delete", oldLine: i + 1, newLine: null, text: a[i] });
      removed++;
      i++;
    }
  }

  // Group changed ranges with contextLines padding
  const changeIndices: number[] = [];
  allLines.forEach((l, idx) => {
    if (l.kind !== "equal") changeIndices.push(idx);
  });
  if (changeIndices.length === 0) {
    return { identical: true, added: 0, removed: 0, hunks: [] };
  }

  const ranges: Array<[number, number]> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(allLines.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const hunks: DiffHunk[] = ranges.map(([s, e], hIdx) => {
    const slice = allLines.slice(s, e + 1);
    const oldLines = slice.filter((l) => l.oldLine !== null);
    const newLines = slice.filter((l) => l.newLine !== null);
    const oldStart = oldLines[0]?.oldLine ?? 1;
    const oldCount = oldLines.length;
    const newStart = newLines[0]?.newLine ?? 1;
    const newCount = newLines.length;
    return {
      id: `hunk-${hIdx}`,
      oldStart,
      oldCount,
      newStart,
      newCount,
      header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      lines: slice,
    };
  });

  return { identical: false, added, removed, hunks };
}

export function applySelectedHunksFallback(
  baseText: string,
  incomingText: string,
  acceptedIds: string[],
  contextLines = 2
): string {
  const accepted = new Set(acceptedIds);
  if (accepted.size === 0) return baseText;
  const diff = computeDiffFallback(baseText, incomingText, contextLines);
  if (diff.identical) return baseText;

  const baseLines = normNewlines(baseText).split("\n");
  const out: string[] = [];
  let cursor = 1; // 1-based line in base

  for (const hunk of diff.hunks) {
    while (cursor < hunk.oldStart && cursor <= baseLines.length) {
      out.push(baseLines[cursor - 1]);
      cursor++;
    }
    if (accepted.has(hunk.id)) {
      for (const l of hunk.lines) {
        if (l.kind !== "delete") out.push(l.text);
      }
    } else {
      for (const l of hunk.lines) {
        if (l.kind !== "insert") out.push(l.text);
      }
    }
    cursor = hunk.oldStart + hunk.oldCount;
  }

  while (cursor <= baseLines.length) {
    out.push(baseLines[cursor - 1]);
    cursor++;
  }
  return out.join("\n");
}

/** Extract a C function / typedef struct / macro definition from source text. */
export function extractSymbolFallback(
  source: string,
  symbolName: string
): { startLine: number; endLine: number; snippet: string; kind: string } | null {
  const lines = normNewlines(source).split("\n");
  const esc = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // 1. #define macro
  const defRe = new RegExp(`^\\s*#\\s*define\\s+${esc}\\b`);
  for (let i = 0; i < lines.length; i++) {
    if (defRe.test(lines[i])) {
      let end = i;
      while (lines[end].trimEnd().endsWith("\\") && end + 1 < lines.length) end++;
      return {
        startLine: i + 1,
        endLine: end + 1,
        snippet: lines.slice(i, end + 1).join("\n"),
        kind: "macro",
      };
    }
  }

  // 2. typedef struct { ... } SymbolName;
  const typedefEndRe = new RegExp(`\\}\\s*${esc}\\s*;`);
  for (let i = 0; i < lines.length; i++) {
    if (typedefEndRe.test(lines[i])) {
      let start = i;
      let depth = 0;
      for (let j = i; j >= 0; j--) {
        for (let k = lines[j].length - 1; k >= 0; k--) {
          if (lines[j][k] === "}") depth++;
          else if (lines[j][k] === "{") depth--;
        }
        if (lines[j].includes("typedef") && depth <= 0) {
          start = j;
          break;
        }
      }
      return {
        startLine: start + 1,
        endLine: i + 1,
        snippet: lines.slice(start, i + 1).join("\n"),
        kind: "struct",
      };
    }
  }

  // 3. C enum enumerator (`FOC_MODE_OPEN_LOOP = 2,` or `FOC_MODE_OPEN_LOOP,`)
  const enumItemRe = new RegExp(`^\\s*${esc}\\s*(?:=|,|$)`);
  for (let i = 0; i < lines.length; i++) {
    if (enumItemRe.test(lines[i])) {
      // Confirm enclosing block is an enum
      for (let j = i; j >= Math.max(0, i - 40); j--) {
        if (/\benum\b/.test(lines[j])) {
          return {
            startLine: i + 1,
            endLine: i + 1,
            snippet: lines[i],
            kind: "enum_value",
          };
        }
        if (lines[j].includes("}")) break;
      }
    }
  }

  // 4. C function definition: `<ret> SymbolName(...) { ... }`
  const fnRe = new RegExp(`\\b${esc}\\s*\\([^;]*$`);
  for (let i = 0; i < lines.length; i++) {
    if (fnRe.test(lines[i]) && !lines[i].trim().startsWith("//")) {
      let openFound = false;
      let depth = 0;
      let end = i;
      for (let j = i; j < lines.length; j++) {
        for (const ch of lines[j]) {
          if (ch === "{") {
            depth++;
            openFound = true;
          } else if (ch === "}") {
            depth--;
          }
        }
        if (openFound && depth === 0) {
          end = j;
          break;
        }
      }
      if (openFound) {
        return {
          startLine: i + 1,
          endLine: end + 1,
          snippet: lines.slice(i, end + 1).join("\n"),
          kind: "function",
        };
      }
    }
  }

  return null;
}

export function extractRegionFallback(
  source: string,
  regionName: string
): { startLine: number; endLine: number; snippet: string } | null {
  const lines = normNewlines(source).split("\n");
  const startPat = `emde:region ${regionName}`;
  let sIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (sIdx < 0) {
      if (lines[i].includes(startPat)) sIdx = i + 1;
    } else if (lines[i].includes("emde:endregion")) {
      return {
        startLine: sIdx + 1,
        endLine: i,
        snippet: lines.slice(sIdx, i).join("\n"),
      };
    }
  }
  return null;
}

export function checkAnchorsFallback(
  files: Map<string, string>,
  markdown: string
): AnchorCheckResult[] {
  const lines = normNewlines(markdown).split("\n");
  const results: AnchorCheckResult[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("<!--") && trimmed.includes("emde:src=")) {
      const srcM = trimmed.match(/emde:src="([^"]+)"/);
      const symM = trimmed.match(/symbol="([^"]+)"/);
      const regM = trimmed.match(/region="([^"]+)"/);
      const linesM = trimmed.match(/lines="(\d+)(?:-(\d+))?"/);
      const hashM = trimmed.match(/hash="([0-9a-fA-F]+)"/);
      if (srcM && (symM || regM || linesM)) {
        let j = i + 1;
        while (j < lines.length && lines[j].trim() === "" && j <= i + 2) j++;
        const fenceM = lines[j]?.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
        if (fenceM) {
          const fChar = fenceM[2][0];
          const fLen = fenceM[2].length;
          let k = j + 1;
          while (k < lines.length) {
            const t = lines[k].trim();
            if (t.length >= fLen && [...t].every((c) => c === fChar)) break;
            k++;
          }
          const docCode = lines.slice(j + 1, k).join("\n");
          const docHash = shortHash(docCode);
          const src = srcM[1];
          const locatorKind = symM ? "symbol" : regM ? "region" : "lines";
          const locatorValue = symM
            ? symM[1]
            : regM
            ? regM[1]
            : `${linesM![1]}-${linesM![2] || linesM![1]}`;
          const locatorLabel = symM ? symM[1] : regM ? `#${regM[1]}` : `L${locatorValue}`;

          const diskContent = files.get(src);
          if (diskContent === undefined) {
            results.push({
              anchorLine: i + 1,
              codeStartLine: j + 2,
              src,
              resolvedPath: null,
              locatorKind,
              locatorValue,
              locatorLabel,
              status: "missing_file",
              docHash,
              recordedHash: hashM?.[1] ?? null,
              liveHash: null,
              docCode,
              liveCode: null,
              liveStartLine: null,
              liveEndLine: null,
              diff: null,
              updatedComment: null,
            });
          } else {
            let found: { startLine: number; endLine: number; snippet: string } | null = null;
            if (symM) {
              const r = extractSymbolFallback(diskContent, symM[1]);
              if (r) found = r;
            } else if (regM) {
              found = extractRegionFallback(diskContent, regM[1]);
            } else if (linesM) {
              const s = Math.max(1, parseInt(linesM[1], 10));
              const e = Math.max(s, parseInt(linesM[2] || linesM[1], 10));
              const srcLines = normNewlines(diskContent).split("\n");
              if (s <= srcLines.length) {
                found = {
                  startLine: s,
                  endLine: Math.min(e, srcLines.length),
                  snippet: srcLines.slice(s - 1, Math.min(e, srcLines.length)).join("\n"),
                };
              }
            }

            if (!found) {
              results.push({
                anchorLine: i + 1,
                codeStartLine: j + 2,
                src,
                resolvedPath: src,
                locatorKind,
                locatorValue,
                locatorLabel,
                status: "missing_anchor",
                docHash,
                recordedHash: hashM?.[1] ?? null,
                liveHash: null,
                docCode,
                liveCode: null,
                liveStartLine: null,
                liveEndLine: null,
                diff: null,
                updatedComment: null,
              });
            } else {
              const liveHash = shortHash(found.snippet);
              const diff = computeDiffFallback(docCode, found.snippet, 2);
              const synced = diff.identical;
              const updatedComment = hashM
                ? trimmed.replace(/hash="[0-9a-fA-F]+"/, `hash="${liveHash}"`)
                : trimmed.replace(/-->$/, `hash="${liveHash}" -->`);
              results.push({
                anchorLine: i + 1,
                codeStartLine: j + 2,
                src,
                resolvedPath: src,
                locatorKind,
                locatorValue,
                locatorLabel,
                status: synced ? "synced" : "drifted",
                docHash,
                recordedHash: hashM?.[1] ?? null,
                liveHash,
                docCode,
                liveCode: found.snippet,
                liveStartLine: found.startLine,
                liveEndLine: found.endLine,
                diff: synced ? null : diff,
                updatedComment,
              });
            }
          }
          i = k + 1;
          continue;
        }
      }
    }
    i++;
  }

  return results;
}

// ==================== Macro Expansion, Eval & Inactive Branches ====================

interface RawMacro {
  name: string;
  body: string;
  sourceFile: string | null;
  sourceLine: number | null;
}

export function collectMacrosFallback(
  files: Map<string, string>,
  extraDefines: Array<[string, string]>,
  currentCode?: string
): Map<string, RawMacro> {
  const map = new Map<string, RawMacro>();
  const scan = (src: string, rel: string | null) => {
    const lines = normNewlines(src).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*))?$/);
      if (m) {
        const body = (m[2] || "").replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, "").trim();
        map.set(m[1], { name: m[1], body, sourceFile: rel, sourceLine: i + 1 });
      }
    }
  };

  for (const [k, v] of files.entries()) {
    if (/\.(h|hpp|c|cpp)$/i.test(k)) scan(v, k);
  }
  for (const [k, v] of extraDefines) {
    map.set(k, { name: k, body: v, sourceFile: "workspace / IDE -D", sourceLine: null });
  }
  if (currentCode) scan(currentCode, "当前代码块");
  return map;
}

export function collectEnumConstantsFallback(
  files: Map<string, string>,
  defines: Map<string, RawMacro>,
  currentCode?: string
): Map<string, RawMacro> {
  const enums = new Map<string, RawMacro>();
  const scan = (src: string, rel: string | null) => {
    if (!src.includes("enum")) return;
    const norm = normNewlines(src);
    const enumBlockRe = /\benum\b[^{};]*\{([\s\S]*?)\}/g;
    let bm: RegExpExecArray | null;
    while ((bm = enumBlockRe.exec(norm)) !== null) {
      const bodyOffset = bm.index + bm[0].indexOf("{") + 1;
      const bodyText = bm[1];
      const baseLine = norm.slice(0, bodyOffset).split("\n").length;
      const bodyLines = bodyText.split("\n");
      let nextVal = 0;
      for (let li = 0; li < bodyLines.length; li++) {
        const cleanLine = bodyLines[li]
          .replace(/\/\/.*$/, "")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .trim();
        if (!cleanLine) continue;
        for (const rawPart of cleanLine.split(",")) {
          const part = rawPart.trim();
          if (!part) continue;
          const em = part.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*(.+))?$/);
          if (!em) continue;
          const name = em[1];
          const rawExpr = em[2]?.trim();
          let exprStr = String(nextVal);
          if (rawExpr) {
            exprStr = rawExpr;
            const merged = new Map<string, RawMacro>([...defines, ...enums]);
            const expanded = expandMacroFallback(rawExpr, merged, 0, new Set([name]));
            const v = evalSimpleCInt(expanded);
            nextVal = v !== null ? v + 1 : nextVal + 1;
          } else {
            nextVal += 1;
          }
          enums.set(name, {
            name,
            body: exprStr,
            sourceFile: rel,
            sourceLine: baseLine + li,
          });
        }
      }
    }
  };

  for (const [k, v] of files.entries()) {
    if (/\.(h|hpp|c|cpp)$/i.test(k)) scan(v, k);
  }
  if (currentCode) scan(currentCode, "当前代码块");
  return enums;
}

function evalSimpleCInt(expr: string): number | null {
  const cleaned = expr
    .replace(/\(\s*(?:u?int(?:8|16|32|64)_t|unsigned(?:\s+\w+)?|int|long)\s*\)/g, "")
    .replace(/\b(0x[0-9a-fA-F]+|0b[01]+|\d+)[uUlL]+\b/g, "$1")
    .trim();
  if (!cleaned || !/^[0-9a-fA-FxXbB\s+\-*/%&|^~<>()!?:=]+$/.test(cleaned)) return null;
  try {
    const val = Function(`"use strict"; return (${cleaned});`)();
    if (typeof val === "number" && Number.isFinite(val)) return Math.trunc(val);
    if (typeof val === "boolean") return val ? 1 : 0;
  } catch {
    return null;
  }
  return null;
}

function expandMacroFallback(
  expr: string,
  defs: Map<string, RawMacro>,
  depth = 0,
  seen = new Set<string>()
): string {
  if (depth >= 12) return expr;
  return expr.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g, (word) => {
    if (seen.has(word)) return word;
    const def = defs.get(word);
    if (!def || !def.body) return word;
    seen.add(word);
    const res = expandMacroFallback(def.body, defs, depth + 1, seen);
    seen.delete(word);
    return res;
  });
}

export function evaluateMacroFallback(
  name: string,
  defs: Map<string, RawMacro>
): MacroEvalResult | null {
  const def = defs.get(name);
  if (!def) return null;
  const expanded = def.body ? expandMacroFallback(def.body, defs, 0, new Set([name])) : "1 (flag)";
  const numericValue = def.body ? evalSimpleCInt(expanded) : 1;
  const hexValue =
    numericValue !== null
      ? numericValue >= 0
        ? `0x${numericValue.toString(16).toUpperCase()}`
        : `-0x${Math.abs(numericValue).toString(16).toUpperCase()}`
      : null;
  return {
    name: def.name,
    rawBody: def.body || "1",
    expanded,
    numericValue,
    hexValue,
    sourceFile: def.sourceFile,
    sourceLine: def.sourceLine,
  };
}

export function findInactiveRegionsFallback(
  code: string,
  defs: Map<string, RawMacro>
): InactiveRegion[] {
  const local = new Map(defs);
  const stack: Array<{
    parentActive: boolean;
    taken: boolean;
    active: boolean;
    inactiveStart: number | null;
    cond: string;
  }> = [];
  const regions: InactiveRegion[] = [];
  const lines = normNewlines(code).split("\n");
  const isActive = () => (stack.length ? stack[stack.length - 1].active : true);

  const evalCond = (arg: string): boolean => {
    const step1 = arg
      .replace(/\bdefined\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g, (_, k) =>
        local.has(k) ? "1" : "0"
      )
      .replace(/\bdefined\s+([A-Za-z_][A-Za-z0-9_]*)/g, (_, k) => (local.has(k) ? "1" : "0"));
    const exp = expandMacroFallback(step1, local).replace(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g, (w) =>
      w === "true" ? "1" : "0"
    );
    const v = evalSimpleCInt(exp);
    return v === null ? true : v !== 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    const t = lines[i].trim();
    if (!t.startsWith("#")) continue;
    const m = t.match(/^#\s*(\w+)(?:\s+(.*))?$/);
    if (!m) continue;
    const dir = m[1];
    const arg = (m[2] || "").replace(/\/\/.*$/, "").trim();

    if (dir === "ifdef" || dir === "ifndef" || dir === "if") {
      const parentActive = isActive();
      let condTrue = false;
      if (parentActive) {
        if (dir === "ifdef") condTrue = local.has(arg.split(/\s+/)[0]);
        else if (dir === "ifndef") condTrue = !local.has(arg.split(/\s+/)[0]);
        else condTrue = evalCond(arg);
      }
      const active = parentActive && condTrue;
      stack.push({
        parentActive,
        taken: condTrue,
        active,
        inactiveStart: parentActive && !active ? ln + 1 : null,
        cond: `#${dir} ${arg}`.trim(),
      });
    } else if (dir === "elif" && stack.length) {
      const f = stack[stack.length - 1];
      if (f.inactiveStart !== null && ln > f.inactiveStart) {
        regions.push({ startLine: f.inactiveStart, endLine: ln - 1, condition: f.cond });
        f.inactiveStart = null;
      }
      const condTrue = f.parentActive && !f.taken && evalCond(arg);
      if (condTrue) f.taken = true;
      f.active = condTrue;
      f.cond = `#elif ${arg}`;
      if (f.parentActive && !f.active) f.inactiveStart = ln + 1;
    } else if (dir === "else" && stack.length) {
      const f = stack[stack.length - 1];
      if (f.inactiveStart !== null && ln > f.inactiveStart) {
        regions.push({ startLine: f.inactiveStart, endLine: ln - 1, condition: f.cond });
        f.inactiveStart = null;
      }
      f.active = f.parentActive && !f.taken;
      f.taken = true;
      f.cond = `#else (${f.cond})`;
      if (f.parentActive && !f.active) f.inactiveStart = ln + 1;
    } else if (dir === "endif" && stack.length) {
      const f = stack.pop()!;
      if (f.inactiveStart !== null && ln > f.inactiveStart) {
        regions.push({ startLine: f.inactiveStart, endLine: ln - 1, condition: f.cond });
      }
    } else if (dir === "define" && isActive()) {
      const dm = arg.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*))?$/);
      if (dm) {
        local.set(dm[1], {
          name: dm[1],
          body: (dm[2] || "").trim(),
          sourceFile: "当前代码块",
          sourceLine: ln,
        });
      }
    } else if (dir === "undef" && isActive()) {
      local.delete(arg.split(/\s+/)[0]);
    }
  }
  return regions;
}

// ==================== C Struct Memory Layout Fallback ====================

function scalarSizeAlign(
  typeName: string,
  isPtr: boolean,
  abi: AbiSpec,
  known: Map<string, [number, number]>
): [number, number] {
  const ptr = abi.pointerBits >= 64 ? 8 : 4;
  if (isPtr) return [ptr, ptr];
  const clean = typeName
    .replace(/\b(const|volatile|struct|__IO|__I|__O)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (known.has(clean)) return known.get(clean)!;
  if (/^(bool|_Bool|char|signed char|unsigned char|int8_t|uint8_t|u8|i8)$/.test(clean)) return [1, 1];
  if (/^(short|unsigned short|int16_t|uint16_t|u16|i16)$/.test(clean)) return [2, 2];
  if (/^(int|unsigned|unsigned int|int32_t|uint32_t|u32|i32|float)$/.test(clean)) return [4, 4];
  if (/^(long|unsigned long|size_t|uintptr_t|intptr_t)$/.test(clean)) return [ptr, ptr];
  if (/^(long long|unsigned long long|int64_t|uint64_t|u64|i64|double)$/.test(clean)) return [8, 8];
  return [4, 4];
}

export function computeStructLayoutsFallback(code: string, abi: AbiSpec): StructLayout[] {
  const layouts: StructLayout[] = [];
  const known = new Map<string, [number, number]>();
  const re = /(?:typedef\s+)?struct(?:\s+([A-Za-z_]\w*))?\s*(?:__attribute__\s*\(\([^)]*\)\)\s*)?\{([\s\S]*?)\}\s*(?:__attribute__\s*\(\([^)]*\)\)\s*)?([A-Za-z_]\w*)?\s*;/g;
  let m: RegExpExecArray | null;

  while ((m = re.exec(code)) !== null) {
    const full = m[0];
    const name = m[3] || m[1] || "AnonymousStruct";
    const body = m[2];
    const packedDetected = /__packed|\bpacked\b/.test(full);
    const effectivePack = abi.pack ?? (packedDetected ? 1 : null);

    const fieldsOut: StructFieldLayout[] = [];
    let offset = 0;
    let maxAlign = 1;
    let paddingBytes = 0;

    for (const rawLine of body.split(";")) {
      const cleaned = rawLine.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
      if (!cleaned) continue;
      const fm = cleaned.match(/^(.+?)\s+(\*?)([A-Za-z_]\w*)(?:\s*\[(\d+)\])?(?:\s*:\s*(\d+))?$/);
      if (!fm) continue;
      const rawType = fm[1].trim();
      const isPtr = fm[2] === "*" || rawType.endsWith("*");
      const fieldName = fm[3];
      const arrLen = fm[4] ? parseInt(fm[4], 10) : null;
      const bitWidth = fm[5] ? parseInt(fm[5], 10) : null;

      const [elemSize, natAlign] = scalarSizeAlign(rawType.replace(/\*$/, ""), isPtr, abi, known);
      const align = Math.max(1, effectivePack ? Math.min(natAlign, effectivePack) : natAlign);
      maxAlign = Math.max(maxAlign, align);

      const rem = offset % align;
      if (rem !== 0) {
        const pad = align - rem;
        fieldsOut.push({
          name: "padding",
          typeName: "pad",
          offset,
          size: pad,
          align: 1,
          isPadding: true,
          arrayLen: null,
          bitWidth: null,
          bitOffset: null,
        });
        offset += pad;
        paddingBytes += pad;
      }

      const totalFieldSize = elemSize * (arrLen ?? 1);
      fieldsOut.push({
        name: fieldName,
        typeName: arrLen ? `${rawType}[${arrLen}]` : isPtr ? `${rawType.replace(/\*$/, "")}*` : rawType,
        offset,
        size: totalFieldSize,
        align,
        isPadding: false,
        arrayLen: arrLen,
        bitWidth,
        bitOffset: bitWidth ? 0 : null,
      });
      offset += totalFieldSize;
    }

    if (fieldsOut.length === 0) continue;
    const tailRem = offset % maxAlign;
    if (tailRem !== 0) {
      const pad = maxAlign - tailRem;
      fieldsOut.push({
        name: "tail padding",
        typeName: "pad",
        offset,
        size: pad,
        align: 1,
        isPadding: true,
        arrayLen: null,
        bitWidth: null,
        bitOffset: null,
      });
      offset += pad;
      paddingBytes += pad;
    }

    const endianShort = abi.endian === "big" ? "BE" : "LE";
    const packLabel = effectivePack ? `packed(${effectivePack})` : `align ${maxAlign}`;
    known.set(name, [offset, maxAlign]);
    layouts.push({
      name,
      totalSize: offset,
      alignment: maxAlign,
      paddingBytes,
      abiLabel: `${abi.pointerBits}-bit ${endianShort} · ${packLabel}`,
      packedDetected,
      fields: fieldsOut,
    });
  }
  return layouts;
}

// ==================== Symbol Lookup & Context Window Fallback ====================

function findStructFieldFallback(
  source: string,
  fieldName: string,
  preferredStruct?: string | null
): { structName: string; lineNo: number; sig: string } | null {
  const lines = normNewlines(source).split("\n");
  const esc = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fieldDeclRe = new RegExp(`\\b${esc}\\b\\s*(?:\\[[^\\]]*\\])?\\s*(?::\\s*\\d+\\s*)?;`);
  let fallbackHit: { structName: string; lineNo: number; sig: string } | null = null;

  for (let i = 0; i < lines.length; i++) {
    if (!/\bstruct\b|\bunion\b/.test(lines[i])) continue;
    // Locate opening `{` and matching `}`
    let startBrace = -1;
    let depth = 0;
    let endLine = -1;
    for (let j = i; j < lines.length; j++) {
      for (const ch of lines[j]) {
        if (ch === "{") {
          if (startBrace < 0) startBrace = j;
          depth++;
        } else if (ch === "}") {
          depth--;
        }
      }
      if (startBrace >= 0 && depth === 0) {
        endLine = j;
        break;
      }
      if (startBrace < 0 && lines[j].includes(";")) break;
    }
    if (startBrace < 0 || endLine < startBrace) continue;

    const tagMatch = lines[i].match(/\b(?:struct|union)\s+([A-Za-z_]\w*)/);
    const typedefMatch = lines[endLine].match(/\}\s*([A-Za-z_]\w*)\s*;/);
    const structName = typedefMatch?.[1] || tagMatch?.[1] || "struct";

    for (let k = startBrace; k <= endLine; k++) {
      const cleaned = lines[k].replace(/\/\/.*$/, "").replace(/\/\*.*?\*\//g, "");
      if (fieldDeclRe.test(cleaned)) {
        const hit = { structName, lineNo: k + 1, sig: lines[k].trim() };
        if (preferredStruct && preferredStruct === structName) return hit;
        if (!fallbackHit) fallbackHit = hit;
      }
    }
    i = endLine;
  }
  return fallbackHit;
}

function inferVarTypeFallback(code: string, varName: string): string | null {
  const builtins = new Set([
    "void", "bool", "char", "short", "int", "long", "float", "double", "unsigned", "signed",
    "size_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t", "int8_t", "int16_t", "int32_t",
    "int64_t", "const", "static", "volatile", "extern", "struct", "enum", "union", "return",
    "typedef", "if", "else", "while", "for", "switch", "case",
  ]);
  const esc = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]*)\\s*(?:\\*\\s*)+${esc}\\b|\\b([A-Za-z_][A-Za-z0-9_]*)\\s+${esc}\\b`);
  const m = code.match(re);
  const cand = m?.[1] || m?.[2] || null;
  return cand && !builtins.has(cand) ? cand : null;
}

function inferReceiverStructFallback(code: string, fieldName: string): string | null {
  const esc = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = code.match(new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]*)\\s*(?:->|\\.)\\s*${esc}\\b`));
  if (!m) return null;
  return inferVarTypeFallback(code, m[1]);
}

export function findSymbolFallback(
  files: Map<string, string>,
  symbolName: string,
  currentCode?: string
): SymbolLocation | null {
  const buildCtx = (src: string, start: number, end: number): ContextLine[] => {
    const ls = normNewlines(src).split("\n");
    const from = ls.length <= 2000 ? 1 : Math.max(1, start - 500);
    const to = ls.length <= 2000 ? ls.length : Math.min(ls.length, end + 500);
    const out: ContextLine[] = [];
    for (let ln = from; ln <= to; ln++) {
      out.push({ lineNo: ln, text: ls[ln - 1], highlight: ln >= start && ln <= end });
    }
    return out;
  };

  for (const [rel, content] of files.entries()) {
    if (!/\.(c|h|cpp|hpp|hh|cc|hxx|cxx|inc|inl|rs)$/i.test(rel) || !content.includes(symbolName)) continue;
    const found = extractSymbolFallback(content, symbolName);
    if (found) {
      const sig = normNewlines(content).split("\n")[found.startLine - 1]?.trim() || symbolName;
      return {
        name: symbolName,
        kind: found.kind,
        filePath: rel,
        relPath: rel,
        startLine: found.startLine,
        endLine: found.endLine,
        signature: sig,
        contextLines: buildCtx(content, found.startLine, found.endLine),
        sourceEngine: "tree-sitter",
      };
    }
  }

  if (currentCode && currentCode.includes(symbolName)) {
    const found = extractSymbolFallback(currentCode, symbolName);
    if (found) {
      const sig = normNewlines(currentCode).split("\n")[found.startLine - 1]?.trim() || symbolName;
      return {
        name: symbolName,
        kind: found.kind,
        filePath: "<current-snippet>",
        relPath: "当前代码块",
        startLine: found.startLine,
        endLine: found.endLine,
        signature: sig,
        contextLines: buildCtx(currentCode, found.startLine, found.endLine),
        sourceEngine: "tree-sitter",
      };
    }
  }

  // Fallback 2: struct member field jump (`huart->baudrate` / `cfg->flags` / bare member)
  const preferredStruct = currentCode ? inferReceiverStructFallback(currentCode, symbolName) : null;
  let fallbackField: SymbolLocation | null = null;
  for (const [rel, content] of files.entries()) {
    if (!/\.(c|h|cpp|hpp|hh|cc|hxx|cxx|inc|inl)$/i.test(rel) || !content.includes(symbolName) || !content.includes("struct")) continue;
    const hit = findStructFieldFallback(content, symbolName, preferredStruct);
    if (hit) {
      const loc: SymbolLocation = {
        name: `${hit.structName}.${symbolName}`,
        kind: "field",
        filePath: rel,
        relPath: rel,
        startLine: hit.lineNo,
        endLine: hit.lineNo,
        signature: hit.sig,
        contextLines: buildCtx(content, hit.lineNo, hit.lineNo),
        sourceEngine: "tree-sitter",
      };
      if (preferredStruct && hit.structName === preferredStruct) return loc;
      if (!fallbackField) fallbackField = loc;
    }
  }
  if (fallbackField) return fallbackField;

  if (currentCode && currentCode.includes(symbolName) && currentCode.includes("struct")) {
    const hit = findStructFieldFallback(currentCode, symbolName, preferredStruct);
    if (hit) {
      return {
        name: `${hit.structName}.${symbolName}`,
        kind: "field",
        filePath: "<current-snippet>",
        relPath: "当前代码块",
        startLine: hit.lineNo,
        endLine: hit.lineNo,
        signature: hit.sig,
        contextLines: buildCtx(currentCode, hit.lineNo, hit.lineNo),
        sourceEngine: "tree-sitter",
      };
    }
  }

  // Fallback 3: variable/parameter type inference (`huart` / `cfg` -> `UartConfig_t`)
  if (currentCode) {
    const varType = inferVarTypeFallback(currentCode, symbolName);
    if (varType && varType !== symbolName) {
      return findSymbolFallback(files, varType, currentCode);
    }
  }

  return null;
}

export function listSymbolsFallback(files: Map<string, string>): SymbolSummary[] {
  const out: SymbolSummary[] = [];
  for (const [rel, content] of files.entries()) {
    if (!/\.(c|h|cpp|hpp|hh|cc|hxx|cxx|inc|inl)$/i.test(rel)) continue;
    const lines = normNewlines(content).split("\n");
    lines.forEach((line, idx) => {
      const dm = line.match(/^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (dm) {
        out.push({ name: dm[1], kind: "macro", relPath: rel, line: idx + 1, signature: line.trim() });
      }
      const sm = line.match(/^\}\s*([A-Za-z_][A-Za-z0-9_]*)\s*;/);
      if (sm) {
        out.push({ name: sm[1], kind: "struct", relPath: rel, line: idx + 1, signature: `typedef struct ${sm[1]}` });
      }
      const fm = line.match(/^(?:static\s+)?[A-Za-z_][\w\s\*]*\b([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/);
      if (fm && !["if", "for", "while", "switch"].includes(fm[1])) {
        out.push({ name: fm[1], kind: "function", relPath: rel, line: idx + 1, signature: line.trim() });
      }
    });
  }
  return out;
}

function cleanSigFallback(raw: string): string {
  return raw
    .replace(/\/\/.*$/, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/=[\s\S]*$/, "")
    .replace(/[;,\s]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatDeclPreservingInitFallback(raw: string): string {
  const noComments = raw
    .replace(/\/\/.*$/, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/[;,\s]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const eq = noComments.indexOf("=");
  if (eq < 0) return noComments;
  const lhs = noComments.slice(0, eq).trim();
  const rhs = noComments.slice(eq + 1).trim();
  if (!rhs) return lhs;
  const rhsFull = rhs.length > 240 ? `${rhs.slice(0, 240).trimEnd()}…` : rhs;
  return `${lhs} = ${rhsFull}`;
}

function shortFilenameFallback(relPath: string | null | undefined): string | null {
  const t = (relPath || "").trim();
  if (
    !t ||
    t === "当前代码块" ||
    t === "<current-snippet>" ||
    t === "宏定义" ||
    t === "workspace / IDE -D"
  ) {
    return null;
  }
  const base = t.replace(/\\/g, "/").split("/").pop()?.trim() || "";
  return base || null;
}

function isSectionBannerCommentFallback(s: string): boolean {
  return /(?:={3,}|-{3,}|\*{3,}|#{3,}|~{3,}|_{3,}|─{3,}|━{3,}|═{3,})/.test(s);
}

function cleanCommentLineFallback(raw: string): string | null {
  let s = raw.trim();
  for (const prefix of ["///<", "//!<", "///", "//!", "//", "/**<", "/*!<", "/**", "/*!", "/*"]) {
    if (s.startsWith(prefix)) {
      s = s.slice(prefix.length).trim();
      break;
    }
  }
  if (s.endsWith("*/")) s = s.slice(0, -2).trim();
  s = s.replace(/^\*+/, "").trim();
  s = s.replace(/^[@\\](?:brief|details)\s+/, "").trim();
  if (
    !s ||
    /^[@\\]/.test(s) ||
    isSectionBannerCommentFallback(s) ||
    /^[=\-*/#_\s]+$/.test(s)
  ) {
    return null;
  }
  const collapsed = s.replace(/\s+/g, " ");
  return collapsed.length > 240 ? `${collapsed.slice(0, 240).trimEnd()}…` : collapsed;
}

function extractDeclDocCommentFallback(source: string, line1Based: number): string | null {
  const lines = normNewlines(source).split("\n");
  const idx = line1Based - 1;
  if (idx < 0 || idx >= lines.length) return null;
  const cur = lines[idx];
  const inlineM = cur.match(/(\/\/.*$|\/\*[\s\S]*?\*\/)/);
  if (inlineM) {
    const doc = cleanCommentLineFallback(inlineM[1]);
    if (doc) return doc;
  }
  if (idx > 0) {
    const prev = lines[idx - 1].trim();
    const isMacroClusterHead =
      cur.trimStart().startsWith("#define") &&
      idx + 1 < lines.length &&
      lines[idx + 1].trimStart().startsWith("#define");
    const isExplicitDoc =
      prev.startsWith("///") ||
      prev.startsWith("//!") ||
      prev.startsWith("/**") ||
      prev.startsWith("/*!");
    if (isMacroClusterHead && !isExplicitDoc) {
      return null;
    }
    if (prev.startsWith("//") || (prev.startsWith("/*") && prev.endsWith("*/"))) {
      return cleanCommentLineFallback(prev);
    }
  }
  return null;
}

function abiNonDefaultTagFallback(abi: AbiSpec): string | null {
  if (abi.pack !== null && abi.pack !== undefined) return `pack(${abi.pack})`;
  if (abi.pointerBits >= 64) return "64b";
  return null;
}

function isObviousFixedScalarFallback(
  typeName: string,
  isPointer: boolean,
  arrayLen: number | null,
  bitWidth: number | null
): boolean {
  if (isPointer || arrayLen !== null || bitWidth !== null) return false;
  const norm = typeName
    .replace(/\b(const|volatile|__IO|__I|__O)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return [
    "bool", "_Bool", "char", "signed char", "unsigned char", "int8_t", "uint8_t", "u8", "i8",
    "short", "unsigned short", "int16_t", "uint16_t", "u16", "i16",
    "int", "unsigned", "unsigned int", "int32_t", "uint32_t", "u32", "i32", "float",
    "int64_t", "uint64_t", "u64", "i64", "double",
  ].includes(norm);
}

function formatHexCompactFallback(val: number): string {
  const n = Math.trunc(val);
  const abs = Math.abs(n);
  const hex = abs <= 0xff ? abs.toString(16).toUpperCase().padStart(2, "0") : abs.toString(16).toUpperCase();
  return `${n < 0 ? "-" : ""}0x${hex}`;
}

function formatMacroOrEnumMetaFallback(
  rawBody: string,
  expanded: string,
  numericValue: number | null,
  isEnum: boolean
): string | null {
  if (numericValue === null || !Number.isFinite(numericValue)) {
    if (expanded && expanded !== rawBody) {
      return expanded.length > 160 ? `${expanded.slice(0, 160).trimEnd()}…` : expanded;
    }
    return null;
  }
  const n = Math.trunc(numericValue);
  const hex = formatHexCompactFallback(n);
  const looksBitmask =
    rawBody.includes("<<") ||
    expanded.includes("<<") ||
    /0[xXbB]/.test(rawBody) ||
    rawBody.includes("|");

  if (n > 0 && looksBitmask && n <= 0xffffffff) {
    const u = n >>> 0;
    let lo = 0;
    while (((u >>> lo) & 1) === 0 && lo < 32) lo++;
    const shifted = u >>> lo;
    if (shifted === 1) {
      return `bit[${lo}] · ${hex}`;
    }
    if (((shifted & (shifted + 1)) >>> 0) === 0) {
      let hi = 31;
      while (((u >>> hi) & 1) === 0 && hi > lo) hi--;
      if (hi > lo) return `bits[${hi}:${lo}] · ${hex}`;
    }
    return `${hex} · ${n}`;
  }

  if (isEnum) {
    return Math.abs(n) >= 16 ? `= ${n} · ${hex}` : `= ${n}`;
  }

  const stripped = rawBody
    .trim()
    .replace(/^\((.*)\)$/, "$1")
    .trim()
    .replace(/[uUlL]+$/, "");
  if (stripped === String(n)) {
    return Math.abs(n) >= 16 ? hex : null;
  }
  return Math.abs(n) >= 16 ? `${n} · ${hex}` : String(n);
}

function findEnclosingEnumNameFallback(source: string, enumValue: string): string | null {
  const esc = enumValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:typedef\\s+)?enum(?:\\s+([A-Za-z_]\\w*))?\\s*\\{[^}]*\\b${esc}\\b[^}]*\\}\\s*([A-Za-z_]\\w*)?`);
  const m = source.match(re);
  return m?.[2] || m?.[1] || null;
}

function inspectLocalOrParamInSnippetFallback(
  code: string,
  symbolName: string
): {
  kind: "param" | "local";
  signature: string;
  enclosingFn: string | null;
  uninit: boolean;
  docComment: string | null;
} | null {
  const esc = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = normNewlines(code).split("\n");
  let currentFn: string | null = null;
  const fnHeadRe =
    /^(?:static\s+|inline\s+|extern\s+)*(?:const\s+|volatile\s+)?[A-Za-z_][\w\s\*]*\b([A-Za-z_]\w*)\s*\(([^;{}]*)\)\s*\{/;
  const paramRe = new RegExp(
    `(?:^|,)\\s*((?:const\\s+|volatile\\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\\s+struct|\\s+enum)?(?:\\s*\\*+\\s*|\\s+)(?:const\\s+)?${esc}(?:\\s*\\[[^\\]]*\\])?)\\s*(?:,|$)`
  );
  const localRe = new RegExp(
    `^\\s*((?:const\\s+|volatile\\s+|static\\s+|register\\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\\s*\\*+\\s*|\\s+)${esc}(?:\\s*\\[[^\\]]*\\])?(?:\\s*=[^;]*)?);`
  );

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = line.match(fnHeadRe);
    if (fm && !["if", "for", "while", "switch"].includes(fm[1])) {
      currentFn = fm[1];
      const pm = fm[2].match(paramRe);
      if (pm) {
        return {
          kind: "param",
          signature: cleanSigFallback(pm[1]),
          enclosingFn: currentFn,
          uninit: false,
          docComment: extractDeclDocCommentFallback(code, i + 1),
        };
      }
      continue;
    }
    if (currentFn && !/^\s*(return|if|while|for|switch|case|typedef)\b/.test(line)) {
      const lm = line.match(localRe);
      if (lm) {
        const sig = formatDeclPreservingInitFallback(lm[1]);
        const isStatic = /^\s*(static|extern)\b/.test(sig);
        return {
          kind: "local",
          signature: sig,
          enclosingFn: currentFn,
          uninit: !sig.includes("=") && !isStatic,
          docComment: extractDeclDocCommentFallback(code, i + 1),
        };
      }
    }
  }
  return null;
}

export function buildSymbolPeekFallback(
  symbolName: string,
  definition: SymbolLocation | null,
  macroEval: MacroEvalResult | null,
  files: Map<string, string>,
  abi: AbiSpec,
  currentCode?: string
): SymbolPeekInfo | null {
  if (macroEval) {
    const isEnum = definition?.kind === "enum_value" || (!macroEval.rawBody && definition?.kind === "enum");
    const defText = definition ? definition.contextLines.map((l) => l.text).join("\n") : "";
    let enumName: string | null = null;
    if (isEnum) {
      if (defText) enumName = findEnclosingEnumNameFallback(defText, symbolName);
      if (!enumName) {
        for (const v of files.values()) {
          if (v.includes("enum") && v.includes(symbolName)) {
            enumName = findEnclosingEnumNameFallback(v, symbolName);
            if (enumName) break;
          }
        }
      }
    }
    const metaRight = formatMacroOrEnumMetaFallback(
      macroEval.rawBody,
      macroEval.expanded,
      macroEval.numericValue,
      Boolean(isEnum || enumName)
    );
    const actualIsEnum = Boolean(isEnum || enumName);
    const sig = actualIsEnum
      ? macroEval.name
      : !macroEval.rawBody
      ? macroEval.name
      : `${macroEval.name}  ${macroEval.rawBody.trim()}`;
    let docComment: string | null = null;
    if (macroEval.sourceFile && macroEval.sourceLine) {
      const src = files.get(macroEval.sourceFile) || currentCode;
      if (src) docComment = extractDeclDocCommentFallback(src, macroEval.sourceLine);
    }
    const rawTrimmed = macroEval.rawBody.trim();
    return {
      kind: actualIsEnum ? "enum" : "macro",
      signature: sig,
      scopeLabel: actualIsEnum ? (enumName ? `enum ${enumName}` : "enum") : "#define",
      metaRight,
      metaTone: metaRight ? "accent" : null,
      subType: null,
      docComment,
      numericValue: macroEval.numericValue,
      numericRaw: rawTrimmed || null,
    };
  }

  // Prefer lexical local/param declaration when symbolName is a variable/param in currentCode
  // (avoids falling through to type-redirected struct definition in Web fallback!)
  if (currentCode && (!definition || definition.name !== symbolName)) {
    const localHit = inspectLocalOrParamInSnippetFallback(currentCode, symbolName);
    if (localHit) {
      return {
        kind: localHit.kind,
        signature: localHit.signature,
        scopeLabel: localHit.enclosingFn
          ? localHit.kind === "param"
            ? `${localHit.enclosingFn}(…)`
            : `${localHit.enclosingFn} { }`
          : null,
        metaRight: localHit.uninit ? "uninit" : null,
        metaTone: localHit.uninit ? "warn" : null,
        subType: null,
        docComment: localHit.docComment,
      };
    }
  }

  if (!definition) return null;
  const defText = definition.contextLines.map((l) => l.text).join("\n");
  const baseLine = definition.contextLines[0]?.lineNo ?? 1;
  const relLine = Math.max(1, definition.startLine - baseLine + 1);
  const docComment = extractDeclDocCommentFallback(defText, relLine);
  const fileShort = shortFilenameFallback(definition.relPath);

  const findStructLayout = (name: string): StructLayout | null => {
    if (defText.includes("struct")) {
      const hit = computeStructLayoutsFallback(defText, abi).find((s) => s.name === name);
      if (hit) return hit;
    }
    for (const [k, v] of files.entries()) {
      if (/\.(h|hpp|c|cpp)$/i.test(k) && v.includes(name) && v.includes("struct")) {
        const hit = computeStructLayoutsFallback(v, abi).find((s) => s.name === name);
        if (hit) return hit;
      }
    }
    return null;
  };

  if (definition.kind === "struct" || definition.kind === "union") {
    const st = findStructLayout(definition.name);
    let metaRight: string | null = null;
    if (st) {
      const parts = [`${st.totalSize} B`];
      if (st.paddingBytes > 0) parts.push(`${st.paddingBytes} B pad`);
      else if (st.packedDetected && abi.pack === null) parts.push("packed");
      const abiTag = abiNonDefaultTagFallback(abi);
      if (abiTag) parts.push(abiTag);
      metaRight = parts.join(" · ");
    }
    const isTypedef = definition.signature.trimStart().startsWith("typedef");
    return {
      kind: definition.kind,
      signature: isTypedef
        ? `typedef ${definition.kind} ${definition.name}`
        : `${definition.kind} ${definition.name}`,
      scopeLabel: fileShort,
      metaRight,
      metaTone: metaRight ? "accent" : null,
      subType: null,
      docComment,
    };
  }

  if (definition.kind === "field") {
    const [structName, fieldName] = definition.name.includes(".")
      ? definition.name.split(".")
      : ["", symbolName];
    const sig = cleanSigFallback(definition.signature) || definition.name;
    let metaRight: string | null = null;
    if (structName) {
      const st = findStructLayout(structName);
      const fld = st?.fields.find((f) => !f.isPadding && f.name === fieldName);
      if (fld) {
        let head = `+0x${fld.offset.toString(16).toUpperCase().padStart(2, "0")}`;
        if (fld.bitWidth !== null && fld.bitOffset !== null) {
          head +=
            fld.bitWidth <= 1
              ? ` [${fld.bitOffset}]`
              : ` [${fld.bitOffset + fld.bitWidth - 1}:${fld.bitOffset}]`;
        }
        const parts = [head];
        if (
          fld.bitWidth === null &&
          !isObviousFixedScalarFallback(fld.typeName, fld.typeName.includes("*"), fld.arrayLen, fld.bitWidth)
        ) {
          parts.push(`${fld.size} B`);
        }
        const abiTag = abiNonDefaultTagFallback(abi);
        if (abiTag) parts.push(abiTag);
        metaRight = parts.join(" · ");
      }
    }
    return {
      kind: "field",
      signature: sig,
      scopeLabel: structName || null,
      metaRight,
      metaTone: metaRight ? "accent" : null,
      subType: null,
      docComment,
    };
  }

  if (definition.kind === "function") {
    const sig = definition.signature.replace(/\{\s*$/, "").replace(/\s+/g, " ").trim();
    return {
      kind: "fn",
      signature: sig || definition.name,
      scopeLabel: fileShort,
      metaRight: null,
      metaTone: null,
      subType: null,
      docComment,
    };
  }

  const isGlobal = definition.kind === "variable";
  return {
    kind: definition.kind === "parameter" ? "param" : isGlobal ? "global" : definition.kind,
    signature: formatDeclPreservingInitFallback(definition.signature) || definition.name,
    scopeLabel: isGlobal ? fileShort || "global" : fileShort,
    metaRight: isGlobal && fileShort ? "global" : null,
    metaTone: isGlobal && fileShort ? "muted" : null,
    subType: null,
    docComment,
  };
}

function normalizePosixRel(path: string): string {
  const parts: string[] = [];
  for (const seg of path.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0) parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

function extractFileDocCommentFallback(source: string): string | null {
  const lines = normNewlines(source).split("\n").slice(0, 12);
  let inBlock = false;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (inBlock) {
      const ends = t.endsWith("*/");
      const doc = cleanCommentLineFallback(t);
      if (doc) return doc;
      if (ends) inBlock = false;
      continue;
    }
    if (t.startsWith("//")) {
      const doc = cleanCommentLineFallback(t);
      if (doc) return doc;
      continue;
    }
    if (t.startsWith("/*")) {
      const ends = t.endsWith("*/") && t.length >= 4;
      const doc = cleanCommentLineFallback(t);
      if (doc) return doc;
      if (!ends) inBlock = true;
      continue;
    }
    break;
  }
  return null;
}

function sharedDirScoreFallback(a: string, b: string): number {
  const ap = a.split("/");
  const bp = b.split("/");
  const lim = Math.min(Math.max(0, ap.length - 1), Math.max(0, bp.length - 1));
  let score = 0;
  for (let i = 0; i < lim; i++) {
    if (ap[i].toLowerCase() === bp[i].toLowerCase()) score++;
    else break;
  }
  return score;
}

export function findIncludeFallback(
  files: Map<string, string>,
  headerPath: string,
  rawInclude: string,
  opts?: { currentFile?: string | null; includeDirs?: string[] }
): { definition: SymbolLocation; peek: SymbolPeekInfo } | null {
  const norm = normalizePosixRel(headerPath);
  if (!norm) return null;

  const currentNorm = opts?.currentFile ? normalizePosixRel(opts.currentFile) : "";
  const candidates: string[] = [];

  if (currentNorm) {
    const dir = currentNorm.includes("/") ? currentNorm.slice(0, currentNorm.lastIndexOf("/")) : "";
    candidates.push(normalizePosixRel(dir ? `${dir}/${headerPath}` : headerPath));
  }
  for (const incDir of opts?.includeDirs ?? []) {
    candidates.push(normalizePosixRel(`${incDir}/${headerPath}`));
  }
  candidates.push(norm);

  let resolvedRel: string | null = null;
  for (const cand of candidates) {
    if (files.has(cand)) {
      resolvedRel = cand;
      break;
    }
  }

  if (!resolvedRel) {
    const suffix = `/${norm}`;
    const suffixLower = suffix.toLowerCase();
    const normLower = norm.toLowerCase();
    const baseLower = (norm.split("/").pop() || norm).toLowerCase();
    let bestTier = 0;
    let bestScore = -1;
    for (const rel of files.keys()) {
      const relNorm = normalizePosixRel(rel);
      const relLower = relNorm.toLowerCase();
      const base = (relNorm.split("/").pop() || "").toLowerCase();
      let tier = 0;
      if (relNorm === norm || relNorm.endsWith(suffix)) tier = 3;
      else if (relLower === normLower || relLower.endsWith(suffixLower)) tier = 2;
      else if (!norm.includes("/") && base === baseLower) tier = 1;
      if (tier === 0) continue;
      const score = currentNorm ? sharedDirScoreFallback(currentNorm, relNorm) : 0;
      if (tier > bestTier || (tier === bestTier && score > bestScore)) {
        bestTier = tier;
        bestScore = score;
        resolvedRel = rel;
      }
    }
  }

  if (!resolvedRel) return null;
  const content = files.get(resolvedRel);
  if (content === undefined) return null;

  const lines = normNewlines(content).split("\n");
  const effectiveLines =
    lines.length > 1 && lines[lines.length - 1] === "" ? lines.slice(0, -1) : lines;
  const lineCount = Math.max(1, effectiveLines.length);
  const maxLines = effectiveLines.length <= 2000 ? effectiveLines.length : 501;
  const contextLines: ContextLine[] = [];
  for (let ln = 1; ln <= maxLines; ln++) {
    contextLines.push({
      lineNo: ln,
      text: effectiveLines[ln - 1] ?? "",
      highlight: ln === 1,
    });
  }
  const basename = resolvedRel.replace(/\\/g, "/").split("/").pop() || resolvedRel;
  const docComment = extractFileDocCommentFallback(content);

  return {
    definition: {
      name: basename,
      kind: "header",
      filePath: resolvedRel,
      relPath: resolvedRel,
      startLine: 1,
      endLine: 1,
      signature: `#include ${rawInclude}`,
      contextLines,
      sourceEngine: "tree-sitter",
    },
    peek: {
      kind: "header",
      signature: resolvedRel,
      scopeLabel: "#include",
      metaRight: `${lineCount} 行`,
      metaTone: "muted",
      subType: null,
      docComment,
    },
  };
}
