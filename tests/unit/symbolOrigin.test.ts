import { describe, expect, it } from "vitest";
import {
  buildFallbackMacroLocation,
  formatSymbolOriginLabel,
  isRealFileOrigin,
  isSnippetOrDocumentOrigin,
  isVirtualMacroOrigin,
} from "@/utils/symbolOrigin";
import type { MacroEvalResult } from "@/types/emde";

describe("symbolOrigin typed protocol helpers", () => {
  it("classifies real file, snippet/document, and virtual macro origins without string sentinels", () => {
    expect(isRealFileOrigin({ kind: "workspaceFile", relPath: "src/uart.h" })).toBe(true);
    expect(isRealFileOrigin({ kind: "sysinc", header: "stdint.h" })).toBe(true);
    expect(isRealFileOrigin({ kind: "toolchain", header: "arm_math.h" })).toBe(true);
    expect(isRealFileOrigin({ kind: "currentSnippet" })).toBe(false);
    expect(isRealFileOrigin({ kind: "cliDefine" })).toBe(false);

    expect(isSnippetOrDocumentOrigin({ kind: "currentSnippet" })).toBe(true);
    expect(isSnippetOrDocumentOrigin({ kind: "currentDocument" })).toBe(true);
    expect(isSnippetOrDocumentOrigin({ kind: "workspaceFile", relPath: "当前代码块" })).toBe(false);

    expect(isVirtualMacroOrigin({ kind: "cliDefine" })).toBe(true);
    expect(isVirtualMacroOrigin({ kind: "macroVirtual" })).toBe(true);
    expect(isVirtualMacroOrigin({ kind: "workspaceFile", relPath: "inc/cfg.h" })).toBe(false);
  });

  it("renders Chinese UI labels strictly at the formatting edge", () => {
    expect(formatSymbolOriginLabel({ kind: "cliDefine" })).toBe("编译参数 (-D)");
    expect(formatSymbolOriginLabel({ kind: "macroVirtual" })).toBe("宏定义");
    expect(formatSymbolOriginLabel({ kind: "currentSnippet" })).toBe("当前代码块");
    expect(formatSymbolOriginLabel({ kind: "currentDocument" })).toBe("当前文档");
    expect(formatSymbolOriginLabel({ kind: "sysinc", header: "stdint.h" })).toBe("sysinc/stdint.h");
    expect(formatSymbolOriginLabel({ kind: "workspaceFile", relPath: "inc/foc.h" })).toBe("inc/foc.h");
  });

  it("builds virtual fallback SymbolLocation from MacroEvalResult using typed origin", () => {
    const cliMacro: MacroEvalResult = {
      name: "USE_HAL_DRIVER",
      rawBody: "1",
      expanded: "1",
      numericValue: 1,
      hexValue: "0x1",
      origin: { kind: "cliDefine" },
      sourceFile: null,
      sourceLine: null,
    };
    const loc = buildFallbackMacroLocation(cliMacro);
    expect(loc.origin).toEqual({ kind: "cliDefine" });
    expect(loc.relPath).toBe("编译参数 (-D)");
    expect(loc.startLine).toBe(0);
    expect(loc.language).toBe("c");
  });
});
