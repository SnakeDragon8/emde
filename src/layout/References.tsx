import React, { useEffect, useMemo, useState } from "react";
import {
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileCode2,
  FileText,
} from "lucide-react";
import type { ReferenceHit, ReferenceResults } from "@/services/references";
import { markdownPath } from "@/services/references";
import { fileLanguage } from "@/services/fileLanguage";
import { isAsmLang, isAsmLocalLabel, isAsmPath, isLinkerLang, isLinkerPath } from "@/utils/asmLdShared";
import {
  collectCodeScopes,
  isBuiltinType,
  isEmbeddedGlobal,
  isUpperMacro,
  syntaxKindToClass,
  tokenizeCodeLine,
  type SyntaxTokenKind,
} from "@/utils/syntaxHighlight";

function splitRelPath(relPath: string): { dir: string; file: string } {
  const slash = relPath.lastIndexOf("/");
  if (slash < 0) return { dir: "", file: relPath };
  return {
    dir: relPath.slice(0, slash + 1),
    file: relPath.slice(slash + 1),
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Resolves the symbol's canonical syntax token kind from its definition & usages
 * so header dot, header title, and all highlighted marks strictly obey the active theme palette
 * (e.g. struct/typedef -> `--ts-type` amber, function -> `--ts-function`, macro -> `--ts-preproc`).
 */
function inferSymbolKind(symbol: string, hits: ReferenceHit[]): SyntaxTokenKind {
  // 1. Canonical built-in / <stdint.h> types (uint8_t, int32_t, size_t...) ALWAYS stay `--ts-builtin-type`
  if (isBuiltinType(symbol)) return "builtin-type";
  if (isUpperMacro(symbol)) return "preproc";

  if (isAsmLocalLabel(symbol)) return "function";

  const defHit = hits.find((h) => h.definition);
  if (defHit?.symbolKind) {
    const valid = defHit.symbolKind as SyntaxTokenKind;
    if (
      valid === "function" ||
      valid === "type" ||
      valid === "builtin-type" ||
      valid === "preproc" ||
      valid === "property" ||
      valid === "parameter" ||
      valid === "global" ||
      valid === "variable"
    ) {
      return valid;
    }
  }
  const defText = (defHit?.display || defHit?.text || "").trim();
  if (defText) {
    if (/^#\s*define\b|^\.(?:equ|set|equiv|macro)\b/i.test(defText)) return "preproc";
    if (/\b(?:typedef|struct|union|enum|class)\b/.test(defText)) return "type";
    const callRe = new RegExp(`\\b${escapeRegExp(symbol)}\\s*\\(`);
    if (callRe.test(defText)) return "function";
    const asmLabelRe = new RegExp(`^${escapeRegExp(symbol)}(?::|\\s+PROC\\b)`, "i");
    if (asmLabelRe.test(defText)) return "function";
  }

  if (symbol.endsWith("_t") || symbol.endsWith("_TypeDef")) return "type";

  const memberRe = new RegExp(`(?:->|\\.)\\s*${escapeRegExp(symbol)}\\b`);
  const callRe = new RegExp(`\\b${escapeRegExp(symbol)}\\s*\\(`);
  let memberVotes = 0;
  let callVotes = 0;
  for (const h of hits) {
    if (memberRe.test(h.text)) memberVotes++;
    if (callRe.test(h.text)) callVotes++;
  }
  if (callVotes > 0 && callVotes >= memberVotes) return "function";
  if (memberVotes > 0) return "property";

  if (isEmbeddedGlobal(symbol)) return "global";
  if (defText && /\([^)]*\b/.test(defText) && new RegExp(`\\([^)]*\\b${escapeRegExp(symbol)}\\b`).test(defText)) {
    return "parameter";
  }

  const firstTok = tokenizeCodeLine(symbol, "c")[0];
  return firstTok?.kind ?? "variable";
}

function syntaxKindToCssVar(kind: SyntaxTokenKind): string {
  switch (kind) {
    case "type":
      return "var(--ts-type)";
    case "builtin-type":
      return "var(--ts-builtin-type)";
    case "function":
      return "var(--ts-function)";
    case "preproc":
    case "macro":
      return "var(--ts-preproc)";
    case "property":
      return "var(--ts-property)";
    case "parameter":
      return "var(--ts-parameter)";
    case "global":
      return "var(--ts-global)";
    case "variable":
    case "ident":
      return "var(--ts-variable)";
    case "keyword":
      return "var(--ts-keyword)";
    case "number":
      return "var(--ts-number)";
    case "string":
      return "var(--ts-string)";
    default:
      return "var(--emde-fg-muted)";
  }
}

function isMarkdownProseLine(raw: string, isMdFile: boolean): boolean {
  if (!isMdFile) return false;
  if (raw.includes("`")) return true;
  if (/^\s*(?:[-*+]\s+|\d+\.\s+|>\s+|#{1,6}\s+)/.test(raw)) return true;
  // Strip C comments (`/* 中文 */` or `// 中文`) before testing for CJK prose so fenced C code
  // lines inside Markdown docs keep full C syntax highlighting identical to `.c`/`.h` files.
  const withoutComments = stripTrailingCodeComment(raw);
  if (/[\u4e00-\u9fff]/.test(withoutComments)) return true;
  return false;
}

/** Strips trailing C/C++/ASM/LD inline comments outside string literals cleanly. */
function stripTrailingCodeComment(line: string, lang = "c"): string {
  const asmMode = isAsmLang(lang);
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inSingle || inDouble) && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "/" && i + 1 < line.length) {
        const next = line[i + 1];
        if (next === "/" || next === "*") {
          return line.slice(0, i).trimEnd();
        }
      }
      if (asmMode && (ch === ";" || ch === "@")) {
        return line.slice(0, i).trimEnd();
      }
    }
  }
  return line;
}

/** Formats a code reference line cleanly: zero comments, zero trailing `{`, preserves real `;`. */
function formatCleanCodeLine(hit: ReferenceHit, symbol: string, lang = "c"): string {
  if (hit.display) return hit.display;
  let text = stripTrailingCodeComment(hit.text, lang).trim();
  // Clean stray typedef closing brace fallback (`} MotorState_t;` -> `typedef MotorState_t;`)
  const closingRe = new RegExp(`^\\}\\s*${escapeRegExp(symbol)}\\s*;?$`);
  if (closingRe.test(text)) {
    return `typedef ${symbol};`;
  }
  // Remove trailing block opener `{` for scannable function/control signatures while keeping statement `;`
  text = text.replace(/\s*\{\s*$/, "").trim();
  // Collapse redundant internal spacing (e.g. aligned struct fields `uint32_t   baudrate`)
  text = text.replace(/\s{2,}/g, " ");
  return text || hit.text.trim();
}

/**
 * Extracts the single clean readable sentence around `symbol` for Markdown prose hits,
 * stripping list prefixes, bold markers, and link URLs — zero artificial `...` chopping.
 */
function extractCleanProseSentence(raw: string, symbol: string): string {
  let cleaned = raw
    .trim()
    .replace(/^(?:[-*+]\s+|\d+\.\s+|>\s*|#{1,6}\s+)/, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .trim();

  if (cleaned.length <= 72) return cleaned;

  const symRe = new RegExp(`\\b${escapeRegExp(symbol)}\\b`);
  const clauses = cleaned
    .split(/(?<=[。！？；])\s*|\s*——\s*/)
    .map((c) => c.trim())
    .filter(Boolean);

  const hitClause = clauses.find((c) => symRe.test(c));
  return hitClause || cleaned;
}

/** Renders syntax-highlighted code preserving exact theme colors on `<mark>`. */
function renderHighlightedCode(
  text: string,
  symbol: string,
  fallbackSymClass: string | null,
  lang = "c"
): React.ReactNode {
  const isC = !isAsmLang(lang) && !isLinkerLang(lang);
  const fullScope = isC && text.includes("(") ? collectCodeScopes(`${text};`) : undefined;
  const scope = fullScope ? { params: fullScope.params, fields: fullScope.fields } : undefined;
  const tokens = tokenizeCodeLine(text, lang, scope);
  const symWithColon = `${symbol}:`;

  return tokens.map((tok, idx) => {
    const cls = syntaxKindToClass(tok.kind);
    if (tok.text === symbol || tok.text === symWithColon) {
      const markCls = fallbackSymClass || cls;
      const hasColon = tok.text === symWithColon;
      return (
        <React.Fragment key={idx}>
          <mark className={`emde-ref-mark${markCls ? ` ${markCls}` : ""}`}>
            {symbol}
          </mark>
          {hasColon && <span className={cls || undefined}>:</span>}
        </React.Fragment>
      );
    }
    if (cls) {
      return (
        <span key={idx} className={cls}>
          {tok.text}
        </span>
      );
    }
    return <React.Fragment key={idx}>{tok.text}</React.Fragment>;
  });
}

/**
 * Renders Markdown prose cleanly without raw backticks `` ` ``:
 * - Natural Chinese/English prose stays in calm UI font
 * - Inline `` `code` `` chips render cleanly in syntax-colored monospace without backticks
 * - Matched `symbol` gets a theme-colored `<mark>` wash
 */
function renderCleanProse(
  sentence: string,
  symbol: string,
  fallbackSymClass: string | null
): React.ReactNode {
  const parts: React.ReactNode[] = [];
  const inlineCodeRe = /`([^`]+)`/g;
  const wordRe = new RegExp(`(\\b${escapeRegExp(symbol)}\\b)`, "g");
  let last = 0;
  let m: RegExpExecArray | null;
  let keyIdx = 0;

  const pushPlainText = (chunk: string) => {
    if (!chunk) return;
    const pieces = chunk.split(wordRe);
    for (const p of pieces) {
      if (!p) continue;
      if (p === symbol) {
        parts.push(
          <mark
            key={`p-${keyIdx++}`}
            className={`emde-ref-mark emde-ref-inline-sym${
              fallbackSymClass ? ` ${fallbackSymClass}` : ""
            }`}
          >
            {p}
          </mark>
        );
      } else {
        parts.push(<React.Fragment key={`t-${keyIdx++}`}>{p}</React.Fragment>);
      }
    }
  };

  while ((m = inlineCodeRe.exec(sentence)) !== null) {
    if (m.index > last) pushPlainText(sentence.slice(last, m.index));
    const inner = m[1];
    parts.push(
      <span key={`c-${keyIdx++}`} className="emde-ref-prose-code">
        {renderHighlightedCode(inner, symbol, fallbackSymClass)}
      </span>
    );
    last = m.index + m[0].length;
  }

  if (last < sentence.length) {
    pushPlainText(sentence.slice(last));
  }
  return parts;
}

function fileTier(relPath: string, hasDefinition: boolean): number {
  if (hasDefinition) return 0;
  if (/\.(h|hpp|hh|hxx|inc|inl)$/i.test(relPath)) return 1;
  if (!markdownPath.test(relPath)) return 2;
  return 3;
}

export const References: React.FC<{
  results: ReferenceResults;
  onOpen: (hit: ReferenceHit) => void;
}> = ({ results, onOpen }) => {
  const { hits, symbol, status } = results;
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [activeKey, setActiveKey] = useState<string | null>(null);

  useEffect(() => {
    setCollapsedGroups({});
    setActiveKey(null);
  }, [symbol]);

  const symbolKind = useMemo(() => inferSymbolKind(symbol, hits), [symbol, hits]);
  const symbolClass = syntaxKindToClass(symbolKind);
  const symbolDotColor = syntaxKindToCssVar(symbolKind);

  const groups = useMemo(() => {
    const map = new Map<string, ReferenceHit[]>();
    for (const hit of hits) {
      let bucket = map.get(hit.relPath);
      if (!bucket) {
        bucket = [];
        map.set(hit.relPath, bucket);
      }
      bucket.push(hit);
    }
    // Sort semantically: Definition file first -> Headers -> Sources -> Markdown docs
    return Array.from(map.entries()).sort(([pathA, rowsA], [pathB, rowsB]) => {
      const tierA = fileTier(pathA, rowsA.some((r) => r.definition));
      const tierB = fileTier(pathB, rowsB.some((r) => r.definition));
      if (tierA !== tierB) return tierA - tierB;
      return pathA.localeCompare(pathB);
    });
  }, [hits]);

  const allCollapsed =
    groups.length > 0 && groups.every(([path]) => Boolean(collapsedGroups[path]));

  const toggleGroup = (path: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [path]: !prev[path] }));
  };

  const toggleAllGroups = () => {
    if (allCollapsed) {
      setCollapsedGroups({});
    } else {
      const next: Record<string, boolean> = {};
      for (const [path] of groups) next[path] = true;
      setCollapsedGroups(next);
    }
  };

  const summaryText =
    status ??
    (hits.length > 0
      ? `${hits.length} 处 · ${groups.length} 文件`
      : "未找到引用");

  return (
    <div className="emde-references emde-view-enter" data-testid="references">
      <div className="emde-ref-header">
        <div className="emde-ref-sym-wrap">
          <span
            className="emde-ref-sym-dot"
            style={{ background: symbolDotColor }}
          />
          <code
            className={`emde-ref-sym${symbolClass ? ` ${symbolClass}` : ""}`}
            title={symbol}
          >
            {symbol}
          </code>
        </div>
        <div className="emde-ref-header-right">
          <span className="emde-ref-summary" role="status">
            {summaryText}
          </span>
          {groups.length > 1 && (
            <button
              type="button"
              className="emde-ref-fold-btn"
              onClick={toggleAllGroups}
              title={allCollapsed ? "展开" : "折叠"}
              aria-label={allCollapsed ? "展开全部文件" : "折叠全部文件"}
            >
              {allCollapsed ? <ChevronsUpDown size={13} /> : <ChevronsDownUp size={13} />}
            </button>
          )}
        </div>
      </div>

      {groups.length === 0 ? (
        <div className="emde-empty-minimal">{status ?? "未找到引用"}</div>
      ) : (
        <div className="emde-ref-groups">
          {groups.map(([path, rows]) => {
            const isOpen = !collapsedGroups[path];
            const isMd = markdownPath.test(path);
            const { dir, file } = splitRelPath(path);

            return (
              <section key={path} className={`emde-ref-group ${isOpen ? "is-open" : ""}`}>
                <div
                  className="emde-ref-group-head"
                  onClick={() => toggleGroup(path)}
                  title={path}
                >
                  <ChevronRight
                    size={12.5}
                    className={`emde-chevron-h ${isOpen ? "is-open" : ""}`}
                  />
                  {isMd ? (
                    <FileText size={13} className="emde-ref-file-icon" />
                  ) : (
                    <FileCode2 size={13} className="emde-ref-file-icon" />
                  )}
                  <span className="emde-ref-path">
                    {dir && <span className="emde-ref-dir">{dir}</span>}
                    <span className="emde-ref-file">{file}</span>
                  </span>
                  <span className="emde-ref-count">{rows.length}</span>
                </div>

                <div
                  className={`emde-collapsible-grid ${isOpen ? "is-open" : ""}`}
                  aria-hidden={!isOpen}
                >
                  <div className="emde-collapsible-inner">
                    <div className="emde-ref-list">
                      {rows.map((hit) => {
                        const rowKey = `${hit.relPath}:${hit.line}:${hit.col}`;
                        const isActive = activeKey === rowKey;
                        const isProse = isMarkdownProseLine(hit.text, isMd);
                        const rowLang = isAsmPath(path)
                          ? "asm"
                          : isLinkerPath(path)
                          ? "ld"
                          : isMd
                          ? /^\s*(?:\.[A-Za-z_]|(?:EXPORT|IMPORT|PROC|ENDP|IF|ENDIF|ldr|str|mov|bl|bx|push|pop|vadd|cmp|bge|b)\b|[A-Za-z_]\w*\s+PROC\b|\.?[A-Za-z_]\w*:)/i.test(
                              hit.text
                            )
                            ? "asm"
                            : "c"
                          : fileLanguage(path);

                        return (
                          <button
                            key={`${hit.line}:${hit.col}`}
                            type="button"
                            data-line={hit.line}
                            className={`emde-ref-row ${isActive ? "is-active" : ""}`}
                            onClick={() => {
                              setActiveKey(rowKey);
                              onOpen(hit);
                            }}
                          >
                            {isProse ? (
                              <span className="emde-ref-prose">
                                {renderCleanProse(
                                  extractCleanProseSentence(hit.text, symbol),
                                  symbol,
                                  symbolClass
                                )}
                              </span>
                            ) : (
                              <code className="emde-ref-code">
                                {renderHighlightedCode(
                                  formatCleanCodeLine(hit, symbol, rowLang),
                                  symbol,
                                  symbolClass,
                                  rowLang
                                )}
                              </code>
                            )}
                            {hit.definition && (
                              <span className="emde-ref-def-badge">定义</span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
};
