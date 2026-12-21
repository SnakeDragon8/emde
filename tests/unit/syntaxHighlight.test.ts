import { describe, expect, it } from "vitest";
import { collectCodeScopes, tokenizeCodeLine } from "@/utils/syntaxHighlight";

describe("Frontend single-line & scope syntax highlighting", () => {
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

  it("classifies builtin types vs user types, void keyword, locals, parameters, globals, and fields", () => {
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
});
