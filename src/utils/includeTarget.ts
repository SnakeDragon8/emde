export interface IncludeHit {
  /** Exact token including delimiters, e.g. `"motor_ctrl.h"` or `<stdint.h>`. */
  raw: string;
  /** Header path inside quotes or angle brackets, e.g. `motor_ctrl.h`. */
  path: string;
  isSystem: boolean;
  /** Offset of opening `"` or `<` in the line (0-based). */
  start: number;
  /** Exclusive offset right after closing `"` or `>` in the line (0-based). */
  end: number;
  /** Offset of first character of `path` inside delimiters (0-based). */
  innerStart: number;
  /** Exclusive offset of `path` inside delimiters (0-based). */
  innerEnd: number;
}

const INCLUDE_LINE_RE = /^(\s*#\s*include(?:_next)?\s*)(?:"([^"\r\n]+)"|<([^>\r\n]+)>)/;

/** Parses a C/C++ `#include "..."` or `#include <...>` line and returns exact character offsets. */
export function matchIncludeLine(lineText: string): IncludeHit | null {
  const m = INCLUDE_LINE_RE.exec(lineText);
  if (!m) return null;
  const quoted = m[2];
  const angled = m[3];
  const path = (quoted ?? angled ?? "").trim();
  if (!path) return null;
  const isSystem = angled !== undefined;
  const start = m[1].length;
  const raw = lineText.slice(start, m[0].length);
  const innerStart = start + 1;
  const innerEnd = m[0].length - 1;
  if (innerEnd <= innerStart) return null;
  return {
    raw,
    path,
    isSystem,
    start,
    end: m[0].length,
    innerStart,
    innerEnd,
  };
}

/** Returns the include target hit when `offset` (0-based in `lineText`) lands on the include path token. */
export function findIncludeTargetAt(lineText: string, offset: number): IncludeHit | null {
  const hit = matchIncludeLine(lineText);
  if (!hit) return null;
  if (offset < hit.start || offset > hit.end) return null;
  return hit;
}

/** Detects whether a `lookupCodeSymbol` query targets an `#include` header (`"..."` or `<...>`). */
export function parseIncludeSymbolName(
  symbolName: string
): { path: string; isSystem: boolean } | null {
  const trimmed = symbolName.trim();
  if (trimmed.length < 3) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const path = trimmed.slice(1, -1).trim();
    return path ? { path, isSystem: false } : null;
  }
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    const path = trimmed.slice(1, -1).trim();
    return path ? { path, isSystem: true } : null;
  }
  return null;
}
