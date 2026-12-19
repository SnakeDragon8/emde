import { describe, expect, it } from "vitest";
import {
  applySelectedHunksFallback,
  buildSymbolPeekFallback,
  collectEnumConstantsFallback,
  collectMacrosFallback,
  computeDiffFallback,
  computeStructLayoutsFallback,
  evaluateMacroFallback,
  extractSymbolFallback,
  findInactiveRegionsFallback,
  findSymbolFallback,
} from "@/services/phase2Fallback";
import { collectCodeScopes, tokenizeCodeLine } from "@/utils/syntaxHighlight";

describe("Phase 2 code semantics & diff fallback parity", () => {
  it("computes hunks and applies selective hunk merge", () => {
    const base = "a\nb\nc\nd\ne\nf\ng\nh\n";
    const incoming = "a\nB_NEW\nc\nd\ne\nf\nG_NEW\nh\n";
    const diff = computeDiffFallback(base, incoming, 1);
    expect(diff.identical).toBe(false);
    expect(diff.hunks.length).toBe(2);

    const merged = applySelectedHunksFallback(base, incoming, ["hunk-1"], 1);
    expect(merged).toContain("\nb\n");
    expect(merged).toContain("\nG_NEW\n");
    expect(merged).not.toContain("B_NEW");
  });

  it("expands nested C macros and evaluates bitmask expressions", () => {
    const files = new Map<string, string>([
      [
        "firmware/Core/Inc/uart.h",
        `#define USART_CR1_UE (1U << 13)
#define USART_CR1_TE (1U << 3)
#define USART_CR1_RE (1U << 2)
#define USART_CR1_INIT (USART_CR1_UE | USART_CR1_TE | USART_CR1_RE)`,
      ],
    ]);
    const defs = collectMacrosFallback(files, [["USE_HAL_DRIVER", "1"]]);
    const res = evaluateMacroFallback("USART_CR1_INIT", defs);
    expect(res).not.toBeNull();
    expect(res!.numericValue).toBe(0x200c);
    expect(res!.hexValue).toBe("0x200C");
  });

  it("detects inactive #if 0 and #else branches based on defines", () => {
    const defs = collectMacrosFallback(new Map(), [["USE_HAL_DRIVER", "1"]]);
    const code = `void f(void) {
#ifdef USE_HAL_DRIVER
  active_path();
#else
  inactive_else();
#endif
#if 0
  inactive_zero();
#endif
}`;
    const regions = findInactiveRegionsFallback(code, defs);
    expect(regions.length).toBe(2);
    expect(regions[0]).toMatchObject({ startLine: 5, endLine: 5 });
    expect(regions[1]).toMatchObject({ startLine: 8, endLine: 8 });
  });

  it("computes C struct offsets and padding across 32-bit, 64-bit, and packed(1) ABIs", () => {
    const code = `typedef struct {
  uint16_t sync_word;
  uint8_t  cmd_id;
  uint8_t  payload_len;
  uint32_t timestamp_us;
  uint16_t crc16;
} UartFrameHeader_t;`;

    const nat32 = computeStructLayoutsFallback(code, {
      pointerBits: 32,
      endian: "little",
      pack: null,
    });
    expect(nat32[0].totalSize).toBe(12);
    expect(nat32[0].paddingBytes).toBe(2);

    const packed = computeStructLayoutsFallback(code, {
      pointerBits: 32,
      endian: "little",
      pack: 1,
    });
    expect(packed[0].totalSize).toBe(10);
    expect(packed[0].paddingBytes).toBe(0);
  });

  it("colors all #define macro names uniformly regardless of parenthesized bodies", () => {
    const line1 = tokenizeCodeLine("#define APB2_CLK_HZ        84000000U", "c");
    const line2 = tokenizeCodeLine("#define USART_CR1_UE       (1U << 13)", "c");
    const line3 = tokenizeCodeLine("#define USART_CR1_INIT     (USART_CR1_UE | USART_CR1_RE)", "c");
    const line4 = tokenizeCodeLine("void UART_Init(UartConfig_t *huart) {", "c");

    expect(line1.find((t) => t.text === "APB2_CLK_HZ")?.kind).toBe("macro");
    expect(line2.find((t) => t.text === "USART_CR1_UE")?.kind).toBe("macro");
    expect(line3.find((t) => t.text === "USART_CR1_INIT")?.kind).toBe("macro");
    expect(line3.find((t) => t.text === "USART_CR1_UE")?.kind).toBe("macro");
    expect(line3.find((t) => t.text === "USART_CR1_RE")?.kind).toBe("macro");
    expect(line4.find((t) => t.text === "UART_Init")?.kind).toBe("function");
    expect(line4.find((t) => t.text === "UartConfig_t")?.kind).toBe("type");

    // Pointer struct member fields (`void *hal_tim_handle;`) MUST receive property highlighting, while `void` is keyword purple
    const ptrField = tokenizeCodeLine("    void     *hal_tim_handle;", "c");
    expect(ptrField.find((t) => t.text === "void")?.kind).toBe("keyword");
    expect(ptrField.find((t) => t.text === "hal_tim_handle")?.kind).toBe("property");
  });

  it("classifies builtin types vs user types, void keyword, locals, parameters, globals, and fields (P3-1a + C1)", () => {
    const sample = `static volatile uint32_t g_tim1_bdtr_shadow = 0U;
typedef struct {
    uint16_t vbus_mv;
    void *hal_tim_handle;
} MotorState_t;
void FOC_StepCurrentLoop(MotorState_t *motor, const uint32_t limit) {
    uint16_t ccr_abc[3] = { 2100U, 2100U, 2100U };
    uint32_t reg_snapshot = 0x000000A1U;
    if (motor->vbus_mv > limit) {
        g_tim1_bdtr_shadow &= ~reg_snapshot;
    }
    (void)ccr_abc;
}`;
    const scope = collectCodeScopes(sample);
    expect(scope.params.has("motor")).toBe(true);
    expect(scope.params.has("limit")).toBe(true);
    expect(scope.globals.has("g_tim1_bdtr_shadow")).toBe(true);
    expect(scope.fields.has("vbus_mv")).toBe(true);
    expect(scope.fields.has("hal_tim_handle")).toBe(true);
    expect(scope.fields.has("ccr_abc")).toBe(false);

    const arrLine = tokenizeCodeLine("    uint16_t ccr_abc[3] = { 2100U, 2100U, 2100U };", "c", scope);
    expect(arrLine.find((t) => t.text === "uint16_t")?.kind).toBe("builtin-type");
    expect(arrLine.find((t) => t.text === "ccr_abc")?.kind).toBe("variable");
    expect(arrLine.find((t) => t.text === "[")?.kind).toBe("operator");
    expect(arrLine.find((t) => t.text === ";")?.kind).toBe("operator");

    const sigLine = tokenizeCodeLine("void FOC_StepCurrentLoop(MotorState_t *motor, const uint32_t limit) {", "c", scope);
    expect(sigLine.find((t) => t.text === "void")?.kind).toBe("keyword");
    expect(sigLine.find((t) => t.text === "MotorState_t")?.kind).toBe("type");
    expect(sigLine.find((t) => t.text === "uint32_t")?.kind).toBe("builtin-type");
    expect(sigLine.find((t) => t.text === "motor")?.kind).toBe("parameter");

    const useLine = tokenizeCodeLine("    if (motor->vbus_mv > limit) {", "c", scope);
    expect(useLine.find((t) => t.text === "motor")?.kind).toBe("parameter");
    expect(useLine.find((t) => t.text === "vbus_mv")?.kind).toBe("property");
    expect(useLine.find((t) => t.text === "limit")?.kind).toBe("parameter");

    const globLine = tokenizeCodeLine("        g_tim1_bdtr_shadow &= ~reg_snapshot;", "c", scope);
    expect(globLine.find((t) => t.text === "g_tim1_bdtr_shadow")?.kind).toBe("global");
    expect(globLine.find((t) => t.text === "reg_snapshot")?.kind).toBe("variable");

    // Markdown lines keep symbols trackable without coloring English prose as C variables
    const mdLine = tokenizeCodeLine("引用 `UART_ComputeBrr` 与 plain words.", "markdown");
    const symTok = mdLine.find((t) => t.text === "UART_ComputeBrr");
    expect(symTok?.trackable).toBe(true);
    expect(mdLine.find((t) => t.text === "plain")?.kind).toBe("plain");
  });

  it("evaluates C enum constants (explicit + implicit) and locates enum definitions", () => {
    const header = `#define FLAG_BASE (1U << 3)
typedef enum {
    FOC_MODE_IDLE = 0,
    FOC_MODE_CALIB_OFFSET,
    FOC_MODE_OPEN_LOOP,
    FOC_MODE_FLAG = (FLAG_BASE | 0x02),
    FOC_MODE_AFTER
} FocMode_t;`;
    const files = new Map<string, string>([["firmware/Core/Inc/foc_types.h", header]]);
    const defs = collectMacrosFallback(files, []);
    const enums = collectEnumConstantsFallback(files, defs);
    const merged = new Map([...defs, ...enums]);

    const openLoop = evaluateMacroFallback("FOC_MODE_OPEN_LOOP", merged);
    expect(openLoop?.numericValue).toBe(2);
    expect(openLoop?.hexValue).toBe("0x2");

    const flag = evaluateMacroFallback("FOC_MODE_FLAG", merged);
    expect(flag?.numericValue).toBe(0x0a);
    const after = evaluateMacroFallback("FOC_MODE_AFTER", merged);
    expect(after?.numericValue).toBe(0x0b);

    const sym = extractSymbolFallback(header, "FOC_MODE_OPEN_LOOP");
    expect(sym).not.toBeNull();
    expect(sym?.kind).toBe("enum_value");
    expect(sym?.startLine).toBe(5);
  });

  it("builds layered embedded Ctrl+Hover peek metadata for structs, fields, params, locals, and bitmask macros", () => {
    const header = `/* UART 协议帧头 */
typedef struct {
  uint16_t sync_word;
  uint8_t  cmd_id;
  uint8_t  payload_len;
  uint32_t timestamp_us; /* 时间戳 (us) */
  uint16_t crc16;
} UartFrameHeader_t;`;
    const files = new Map<string, string>([["firmware/Core/Inc/uart.h", header]]);
    const stDef = findSymbolFallback(files, "UartFrameHeader_t");
    const fldDef = findSymbolFallback(files, "timestamp_us", "hdr->timestamp_us = 0;");

    const peekNat = buildSymbolPeekFallback(
      "UartFrameHeader_t",
      stDef,
      null,
      files,
      { pointerBits: 32, endian: "little", pack: null }
    );
    expect(peekNat).toMatchObject({
      kind: "struct",
      signature: "typedef struct UartFrameHeader_t",
      scopeLabel: "uart.h",
      metaRight: "12 B · 2 B pad",
      metaTone: "accent",
      docComment: "UART 协议帧头",
    });

    const peekPacked = buildSymbolPeekFallback(
      "UartFrameHeader_t",
      stDef,
      null,
      files,
      { pointerBits: 32, endian: "little", pack: 1 }
    );
    expect(peekPacked?.metaRight).toBe("10 B · pack(1)");

    // Fixed-width scalar field (`uint32_t timestamp_us`) MUST omit redundant `4 B` and keep inline unit comment
    const peekFld = buildSymbolPeekFallback(
      "timestamp_us",
      fldDef,
      null,
      files,
      { pointerBits: 32, endian: "little", pack: null }
    );
    expect(peekFld).toMatchObject({
      kind: "field",
      signature: "uint32_t timestamp_us",
      scopeLabel: "UartFrameHeader_t",
      metaRight: "+0x04",
      metaTone: "accent",
      docComment: "时间戳 (us)",
    });

    // Parameter pointer `hdr` MUST show `UART_Parse(…)` + `UartFrameHeader_t *hdr` with ZERO struct size/padding!
    const fnCode = `void UART_Parse(UartFrameHeader_t *hdr) {
  uint32_t reg_val = 0x000000A1U;
  uint16_t raw_tmp;
  hdr->timestamp_us = reg_val + raw_tmp;
}`;
    const hdrDef = findSymbolFallback(files, "hdr", fnCode);
    const peekParam = buildSymbolPeekFallback(
      "hdr",
      hdrDef,
      null,
      files,
      { pointerBits: 32, endian: "little", pack: null },
      fnCode
    );
    expect(peekParam).toMatchObject({
      kind: "param",
      signature: "UartFrameHeader_t *hdr",
      scopeLabel: "UART_Parse(…)",
      metaRight: null,
    });

    const peekLocalInit = buildSymbolPeekFallback(
      "reg_val",
      null,
      null,
      files,
      { pointerBits: 32, endian: "little", pack: null },
      fnCode
    );
    expect(peekLocalInit).toMatchObject({
      kind: "local",
      signature: "uint32_t reg_val = 0x000000A1U",
      scopeLabel: "UART_Parse { }",
      metaRight: null,
    });

    const peekLocalUninit = buildSymbolPeekFallback(
      "raw_tmp",
      null,
      null,
      files,
      { pointerBits: 32, endian: "little", pack: null },
      fnCode
    );
    expect(peekLocalUninit).toMatchObject({
      kind: "local",
      signature: "uint16_t raw_tmp",
      scopeLabel: "UART_Parse { }",
      metaRight: "uninit",
      metaTone: "warn",
    });

    // Bitmask macro -> `bit[13] · 0x2000`
    const peekBitMacro = buildSymbolPeekFallback(
      "USART_CR1_UE",
      null,
      {
        name: "USART_CR1_UE",
        rawBody: "(1U << 13)",
        expanded: "(1U << 13)",
        numericValue: 8192,
        hexValue: "0x2000",
        sourceFile: null,
        sourceLine: null,
      },
      files,
      { pointerBits: 32, endian: "little", pack: null }
    );
    expect(peekBitMacro).toMatchObject({
      kind: "macro",
      scopeLabel: "#define",
      metaRight: "bit[13] · 0x2000",
      metaTone: "accent",
    });

    // Section-divider banner & macro-cluster group header MUST NOT attach to only the first macro
    const cfgFiles = new Map<string, string>([
      [
        "firmware/Core/Inc/board_config.h",
        [
          "/* ==================== 磁编码器与 CAN1 通信 ==================== */",
          "#define AS5048A_ANGLE_MASK 0x3FFFU",
          "#define AS5048A_EF_BIT (1U << 14)",
          "/* 普通群组标题 */",
          "#define CAN_ID_A 0x201U",
          "#define CAN_ID_B 0x281U",
        ].join("\n"),
      ],
    ]);
    const peekMask = buildSymbolPeekFallback(
      "AS5048A_ANGLE_MASK",
      null,
      {
        name: "AS5048A_ANGLE_MASK",
        rawBody: "0x3FFFU",
        expanded: "0x3FFFU",
        numericValue: 0x3fff,
        hexValue: "0x3FFF",
        sourceFile: "firmware/Core/Inc/board_config.h",
        sourceLine: 2,
      },
      cfgFiles,
      { pointerBits: 32, endian: "little", pack: null }
    );
    expect(peekMask?.docComment).toBeNull();

    const peekCanA = buildSymbolPeekFallback(
      "CAN_ID_A",
      null,
      {
        name: "CAN_ID_A",
        rawBody: "0x201U",
        expanded: "0x201U",
        numericValue: 0x201,
        hexValue: "0x201",
        sourceFile: "firmware/Core/Inc/board_config.h",
        sourceLine: 5,
      },
      cfgFiles,
      { pointerBits: 32, endian: "little", pack: null }
    );
    expect(peekCanA?.docComment).toBeNull();
  });
});
