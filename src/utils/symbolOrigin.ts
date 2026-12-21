import type { MacroEvalResult, SymbolLocation, SymbolOrigin } from "@/types/emde";

export function isRealFileOrigin(origin: SymbolOrigin): boolean {
  return (
    origin.kind === "workspaceFile" ||
    origin.kind === "sysinc" ||
    origin.kind === "toolchain"
  );
}

export function isWorkspaceFileOrigin(
  origin: SymbolOrigin
): origin is { kind: "workspaceFile"; relPath: string } {
  return origin.kind === "workspaceFile";
}

export function isVirtualMacroOrigin(origin: SymbolOrigin): boolean {
  return origin.kind === "cliDefine" || origin.kind === "macroVirtual";
}

export function isSnippetOrDocumentOrigin(origin: SymbolOrigin): boolean {
  return origin.kind === "currentSnippet" || origin.kind === "currentDocument";
}

export function formatSymbolOriginLabel(origin: SymbolOrigin, fallbackRelPath?: string): string {
  switch (origin.kind) {
    case "workspaceFile":
      return origin.relPath || fallbackRelPath || "";
    case "sysinc":
      return `sysinc/${origin.header}`;
    case "toolchain":
      return `toolchain/${origin.header}`;
    case "currentSnippet":
      return "当前代码块";
    case "currentDocument":
      return "当前文档";
    case "cliDefine":
      return "编译参数 (-D)";
    case "macroVirtual":
      return "宏定义";
  }
}

export function buildFallbackMacroLocation(macroEval: MacroEvalResult): SymbolLocation {
  const isVirtual = isVirtualMacroOrigin(macroEval.origin) || macroEval.sourceLine == null;
  const lineNo = isVirtual ? 0 : (macroEval.sourceLine ?? 1);
  const displayRel = formatSymbolOriginLabel(macroEval.origin, macroEval.sourceFile ?? undefined);
  const decl = `#define ${macroEval.name}${macroEval.rawBody ? ` ${macroEval.rawBody}` : ""}`;
  return {
    name: macroEval.name,
    kind: "macro",
    origin: macroEval.origin,
    filePath: macroEval.sourceFile || "",
    relPath: displayRel,
    startLine: lineNo,
    endLine: lineNo,
    signature: decl,
    contextLines: [
      {
        lineNo,
        text: decl,
        highlight: true,
      },
    ],
    sourceEngine: "tree-sitter",
    language: "c",
  };
}
