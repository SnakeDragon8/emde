import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { foldable, syntaxTree } from "@codemirror/language";
import { highlightTree } from "@lezer/highlight";
import { buildEmbeddedLanguage, getEmbeddedCmLanguage } from "@/codeblock/embeddedLanguages";
import { Language } from "@codemirror/language";
import { emdeHighlightStyle } from "@/codeblock/treeSitterPlugin";
import { fileLanguage } from "@/services/fileLanguage";
import { highlightCLikeWithInlineAsm } from "@/utils/syntaxHighlight";
import {
  buildSymbolPeekFallback,
  findSymbolFallback,
  listSymbolsFallback,
} from "@/services/phase2Fallback";
import { identifierAt, scanReferences } from "@/services/references";

function inspectHighlights(lang: string, doc: string) {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const state = EditorState.create({
      doc,
      extensions: buildEmbeddedLanguage(lang),
    });
    const tree = syntaxTree(state);
    const styled: Array<{ text: string; classes: string }> = [];
    highlightTree(tree, emdeHighlightStyle, (from, to, classes) => {
      styled.push({ text: doc.slice(from, to), classes });
    });
    expect(warnSpy).not.toHaveBeenCalled();
    return { state, styled };
  } finally {
    warnSpy.mockRestore();
  }
}

describe("Embedded Languages Highlighting & Folding", () => {
  it("highlights ARM/Keil/RISC-V assembly with registers, directives, labels, and multiline comments without warnings", () => {
    const code = [
      "/* Startup vector",
      "   comment line 2 */",
      "#include <reg.h>",
      ".syntax unified",
      "Reset_Handler:",
      "    ldr r0, =0x20001000",
      "    movs sp, r0 ; init stack",
      "    bx lr",
    ].join("\n");
    const { styled } = inspectHighlights("asm", code);
    const texts = styled.map((s) => s.text);
    expect(texts).toContain(".syntax");
    expect(texts).toContain("Reset_Handler:");
    expect(texts).toContain("ldr");
    expect(texts).toContain("r0");
    expect(texts).toContain("sp");
    expect(texts).toContain("=0x20001000");
    expect(texts).toContain("; init stack");
  });

  it("highlights GCC LD / Keil Scatter / IAR ICF linker scripts with multiline comments and brace folding", () => {
    const code = [
      "/* STM32F407 memory map",
      "   flash + ccmram */",
      "MEMORY {",
      "  FLASH (rx) : ORIGIN = 0x08000000, LENGTH = 512K",
      "  CCMRAM (rw) : ORIGIN = 0x10000000, LENGTH = 64K",
      "}",
      "SECTIONS {",
      "  .isr_vector : { KEEP(*(.isr_vector)) }",
      "}",
    ].join("\n");
    const { state, styled } = inspectHighlights("ld", code);
    const texts = styled.map((s) => s.text);
    expect(texts).toContain("MEMORY");
    expect(texts).toContain("ORIGIN");
    expect(texts).toContain("0x08000000");
    expect(texts).toContain("512K");
    expect(texts).toContain(".isr_vector");
    const line3 = state.doc.line(3);
    expect(foldable(state, line3.from, line3.to)).toEqual({
      from: line3.to,
      to: state.doc.line(6).to,
    });
  });

  it("highlights CMake and Makefile with generator expressions, targets, and block folding", () => {
    const cmake = [
      "# Build firmware",
      "if(STM32_F4)",
      '  target_compile_definitions(fw PRIVATE USE_HAL_DRIVER "$<CONFIG:Debug>")',
      "  set(MCU_FLAGS ${COMMON_FLAGS})",
      "endif()",
    ].join("\n");
    const cm = inspectHighlights("cmake", cmake);
    expect(cm.styled.map((s) => s.text)).toEqual(
      expect.arrayContaining(["if", "target_compile_definitions", "PRIVATE", "${COMMON_FLAGS}"])
    );
    const l2 = cm.state.doc.line(2);
    expect(foldable(cm.state, l2.from, l2.to)).toEqual({
      from: l2.to,
      to: cm.state.doc.line(5).to,
    });

    const mk = [
      ".PHONY: all clean",
      "CC := arm-none-eabi-gcc",
      "all: build/fw.elf",
      "\t$(CC) -o $@ $<",
    ].join("\n");
    const m = inspectHighlights("make", mk);
    expect(m.styled.map((s) => s.text)).toEqual(
      expect.arrayContaining([".PHONY", "CC", "all", "$(CC)", "$@", "$<"])
    );
  });

  it("highlights Device Tree (DTS), Kconfig, Verilog/SV, TOML, INI, and Diff cleanly", () => {
    const dts = [
      "/dts-v1/;",
      "usart1: serial@40011000 {",
      '  compatible = "st,stm32-usart";',
      "  reg = <0x40011000 0x400>;",
      "  clocks = <&rcc STM32_CLOCK>;",
      "};",
    ].join("\n");
    const d = inspectHighlights("dts", dts);
    expect(d.styled.map((s) => s.text)).toEqual(
      expect.arrayContaining(["/dts-v1/", "usart1", "@40011000", "compatible", "0x40011000", "&rcc", "STM32_CLOCK"])
    );
    const dl2 = d.state.doc.line(2);
    expect(foldable(d.state, dl2.from, dl2.to)?.to).toBe(d.state.doc.line(6).to);

    const kcfg = [
      "config FOC_ENABLE",
      '  bool "Enable FOC loop"',
      "  default y",
      "  help",
      "    if default bool should stay muted in help",
    ].join("\n");
    const k = inspectHighlights("kconfig", kcfg);
    expect(k.styled.map((s) => s.text)).toEqual(expect.arrayContaining(["config", "FOC_ENABLE", "bool", "y"]));

    const sv = [
      "`timescale 1ns/1ps",
      "module pwm_gen #(parameter int W = 16) (input logic clk);",
      "  logic [7:0] duty = 8'hA5;",
      "  initial $display(\"ready\");",
      "endmodule",
    ].join("\n");
    const v = inspectHighlights("verilog", sv);
    expect(v.styled.map((s) => s.text)).toEqual(
      expect.arrayContaining(["`timescale", "module", "logic", "8'hA5", "$display", "endmodule"])
    );
    const vl2 = v.state.doc.line(2);
    expect(foldable(v.state, vl2.from, vl2.to)?.to).toBe(v.state.doc.line(5).to);

    const toml = ['[package]', 'name = "emde"', 'port = 0x1A', 'enabled = true'].join("\n");
    const tm = inspectHighlights("toml", toml);
    expect(tm.styled.map((s) => s.text)).toEqual(expect.arrayContaining(["[package]", "name", "0x1A", "true"]));

    const ini = ['[openocd]', 'speed = 4000', '; comment'].join("\n");
    expect(inspectHighlights("ini", ini).styled.map((s) => s.text)).toEqual(
      expect.arrayContaining(["[openocd]", "speed", "4000", "; comment"])
    );

    const diff = ["diff --git a/a.c b/a.c", "@@ -1,2 +1,2 @@", "-old_val", "+new_val"].join("\n");
    const df = inspectHighlights("diff", diff);
    expect(df.styled.map((s) => s.text)).toEqual(
      expect.arrayContaining(["diff --git a/a.c b/a.c", "@@ -1,2 +1,2 @@", "-old_val", "+new_val"])
    );
  });

  it("maps embedded filenames and extensions accurately in fileLanguage()", () => {
    expect(fileLanguage("startup_stm32f407.S")).toBe("asm");
    expect(fileLanguage("STM32F407VG_FLASH.ld")).toBe("ld");
    expect(fileLanguage("scatter/app.sct")).toBe("ld");
    expect(fileLanguage("iar/stm32.icf")).toBe("ld");
    expect(fileLanguage("boards/stm32f4.dts")).toBe("dts");
    expect(fileLanguage("boards/app.overlay")).toBe("dts");
    expect(fileLanguage("drivers/Kconfig")).toBe("kconfig");
    expect(fileLanguage("configs/stm32f4_defconfig")).toBe("kconfig");
    expect(fileLanguage(".config")).toBe("kconfig");
    expect(fileLanguage("CMakeLists.txt")).toBe("cmake");
    expect(fileLanguage("Makefile")).toBe("make");
    expect(fileLanguage("rtl/pwm.sv")).toBe("verilog");
    expect(fileLanguage("patches/fix.patch")).toBe("diff");
  });

  it("highlights quirky ARM/Keil/RISC-V/x86 standalone ASM syntax without warnings", () => {
    const code = [
      ".type Reset_Handler, %function",
      "Reset_Handler:",
      "1:",
      "    vadd.f32 s0, s1, s2",
      "    bne 1b",
      "    bl  FOC_StepCurrentLoop",
      "    IMPORT |Image$$RW_IRAM1$$ZI$$Base|",
      "    IF :DEF: USE_HAL_DRIVER :LAND: (1 :SHL: 4)",
      "# RISC-V comment & compressed instruction",
      "    lui t1, %hi(g_trap_cnt)",
      "    c.addi sp, -16",
      "    movl $0x10, %eax",
      "    mov dword ptr [esp], eax",
    ].join("\n");
    const { styled } = inspectHighlights("asm", code);
    const texts = styled.map((s) => s.text);
    expect(texts).toEqual(
      expect.arrayContaining([
        "%function",
        "1:",
        "vadd.f32",
        "1b",
        "FOC_StepCurrentLoop",
        "|Image$$RW_IRAM1$$ZI$$Base|",
        ":DEF:",
        ":LAND:",
        ":SHL:",
        "# RISC-V comment & compressed instruction",
        "%hi",
        "c.addi",
        "$0x10",
        "%eax",
        "dword",
        "ptr",
      ])
    );
  });

  it("highlights GCC, CMSIS, IAR, and Keil C/C++ inline assembly dialects in Web fallback", () => {
    const cCode = [
      "static inline uint32_t enter_crit(uint32_t raw_val) {",
      "    uint32_t pm = 0U;",
      '    __asm__ __volatile__("mrs %[out], primask\\n\\t" : [out] "=r"(pm) : "r"(raw_val) : "memory");',
      '    __ASM volatile("dsb 0xF" ::: "memory");',
      "    return pm;",
      "}",
      "__asm void PendSV_Handler(void) {",
      "    PRESERVE8",
      "    MRS r0, psp",
      "    BL FOC_StepCurrentLoop",
      "    BX lr",
      "}",
    ].join("\n");
    const spans = highlightCLikeWithInlineAsm("c", cCode);
    const spanAt = (needle: string, fromLast = false) => {
      const idx = fromLast ? cCode.lastIndexOf(needle) : cCode.indexOf(needle);
      return spans.find((s) => s.startByte === idx && s.endByte === idx + needle.length)?.kind;
    };
    expect(spanAt("mrs")).toBe("keyword");
    expect(spanAt("%[out]")).toBe("preproc");
    // Symbolic operand alias `[out]` in constraint list matches `%[out]` preproc color
    const aliasIdx = cCode.lastIndexOf("[out]") + 1;
    expect(spans.find((s) => s.startByte === aliasIdx && s.endByte === aliasIdx + 3)?.kind).toBe("preproc");
    expect(identifierAt(cCode, aliasIdx + 1, "c")).toBeNull();
    expect(spanAt("primask")).toBe("parameter");
    expect(spanAt("dsb")).toBe("keyword");
    expect(spanAt("0xF")).toBe("number");
    expect(spanAt("PRESERVE8")).toBe("preproc");
    expect(spanAt("MRS")).toBe("keyword");
    expect(spanAt("psp")).toBe("parameter");
    expect(spanAt("FOC_StepCurrentLoop")).toBe("function");
    expect(spanAt("lr", true)).toBe("parameter");
  });

  it("resolves ASM <-> C <-> Linker Script symbols, radices, and references in Web fallback", () => {
    const asmSrc = [
      ".equ SCB_CPACR_ADDR, 0xE000ED88 ; FPU CPACR",
      ".type Reset_Handler, %function",
      "Reset_Handler:",
      "    ldr r0, =_estack",
      "    bl  FOC_Step",
    ].join("\n");
    const ldSrc = [
      "ENTRY(Reset_Handler)",
      "_estack = ORIGIN(RAM) + LENGTH(RAM); /* 栈顶 */",
      "MEMORY {",
      "  RAM (xrw) : ORIGIN = 0x20000000, LENGTH = 128K",
      "}",
    ].join("\n");
    const cSrc = "extern uint32_t _estack;\nvoid FOC_Step(void) { (void)_estack; }\n";
    const files = new Map<string, string>([
      ["firmware/Core/Startup/startup.S", asmSrc],
      ["firmware/STM32F407VG_FLASH.ld", ldSrc],
      ["firmware/Core/Src/foc.c", cSrc],
    ]);
    const abi = { pointerBits: 32 as const, endian: "little" as const, pack: null };

    // `_estack` defers past `extern` in C to `.ld` and evaluates 0x20000000 + 128K = 0x20020000
    const estackLoc = findSymbolFallback(files, "_estack", cSrc, "c");
    expect(estackLoc?.relPath).toBe("firmware/STM32F407VG_FLASH.ld");
    const estackPeek = buildSymbolPeekFallback("_estack", estackLoc, null, files, abi, cSrc);
    expect(estackPeek?.numericValue).toBe(0x20020000);
    expect(estackPeek?.metaRight).toBe("linker");

    // `Reset_Handler` from `.ld` resolves to `.S`
    const resetLoc = findSymbolFallback(files, "Reset_Handler", ldSrc, "ld");
    expect(resetLoc?.relPath).toBe("firmware/Core/Startup/startup.S");
    expect(resetLoc?.kind).toBe("function");

    // `SCB_CPACR_ADDR` `.equ` evaluates to 0xE000ED88
    const equLoc = findSymbolFallback(files, "SCB_CPACR_ADDR", asmSrc, "asm");
    const equPeek = buildSymbolPeekFallback("SCB_CPACR_ADDR", equLoc, null, files, abi, asmSrc);
    expect(equPeek?.numericValue).toBe(0xe000ed88);

    // ASM registers/mnemonics are excluded from identifierAt; symbols are included
    expect(identifierAt("ldr r0, =_estack", 1, "asm")).toBeNull();
    expect(identifierAt("ldr r0, =_estack", 5, "asm")).toBeNull();
    expect(identifierAt("ldr r0, =_estack", 11, "asm")?.symbol).toBe("_estack");
    expect(identifierAt("ENTRY(Reset_Handler)", 1, "ld")).toBeNull();
    expect(identifierAt("ENTRY(Reset_Handler)", 9, "ld")?.symbol).toBe("Reset_Handler");

    // Cross-file listSymbolsFallback & scanReferences
    const listed = listSymbolsFallback(files).map((s) => s.name);
    expect(listed).toEqual(expect.arrayContaining(["Reset_Handler", "SCB_CPACR_ADDR", "_estack", "RAM", "FOC_Step"]));

    const asmRefs = scanReferences("firmware/Core/Startup/startup.S", asmSrc, "Reset_Handler");
    const ldRefs = scanReferences("firmware/STM32F407VG_FLASH.ld", ldSrc, "Reset_Handler");
    expect(asmRefs.some((h) => h.definition)).toBe(true);
    expect(ldRefs.some((h) => !h.definition)).toBe(true);

    // GAS file-local `.L*` labels resolve strictly within current file/snippet & support references
    const localAsm = "Reset_Handler:\n  bge .Lenter_main\n.Lenter_main: /* 进入入口 */\n  bl main\n";
    expect(identifierAt(localAsm, localAsm.indexOf(".Lenter_main") + 3, "asm")?.symbol).toBe(".Lenter_main");
    const localLoc = findSymbolFallback(files, ".Lenter_main", localAsm, "asm", "firmware/Core/Startup/startup.S");
    expect(localLoc?.kind).toBe("label");
    expect(localLoc?.startLine).toBe(3);
    const localPeek = buildSymbolPeekFallback(".Lenter_main", localLoc, null, files, abi, localAsm);
    expect(localPeek?.metaRight).toBe("local");
    expect(localPeek?.docComment).toBe("进入入口");
    const localRefs = scanReferences("firmware/Core/Startup/startup.S", localAsm, ".Lenter_main");
    expect(localRefs).toHaveLength(2);
    expect(localRefs.filter((r) => r.definition)).toHaveLength(1);

    // Inline unanchored ASM snippet preserves `language: "asm"` for ContextWindowPane highlighting
    const inlineAsm = "SysTick_Handler PROC\n  EXPORT SysTick_Handler\n  ENDP\n";
    const inlineLoc = findSymbolFallback(files, "SysTick_Handler", inlineAsm, "asm");
    expect(inlineLoc?.relPath).toBe("当前代码块");
    expect(inlineLoc?.language).toBe("asm");
    expect(buildSymbolPeekFallback("SysTick_Handler", inlineLoc, null, files, abi, inlineAsm)?.metaRight).toBe("asm");

    // Nested Markdown fenced language helper returns real CodeMirror Language instances
    expect(getEmbeddedCmLanguage("asm")).toBeInstanceOf(Language);
    expect(getEmbeddedCmLanguage("ld")).toBeInstanceOf(Language);
  });
});
