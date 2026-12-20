import { readFileSync } from "node:fs";
import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

const file = "firmware/Core/Src/uart.c";
const source = "/* *ptr* */\r\n#define FLAGS (1U << 3)\r\n#if 0\r\nint *off;\r\n#endif\r\nint *ptr;\r\n";

async function open(page: Page, name = "uart.c") {
  await page.keyboard.press("Control+k");
  await page.keyboard.insertText(name);
  await page.locator(".emde-palette-item").filter({ hasText: name }).first().click();
  await expect(page.getByTestId("source-editor")).toBeVisible();
  await expect(page.locator(".ProseMirror")).toHaveCount(0);
}

test("file tabs retain CRLF, raw pointers, history, print lines and Markdown mode", async ({ page }) => {
  await page.addInitScript(({ file, source }) => {
    if (window !== top) return;
    if (!localStorage.getItem("emde:demo-edits")) {
      localStorage.setItem("emde:demo-edits", JSON.stringify({ [file]: source }));
    }
  }, { file, source });
  await page.goto("/");
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await open(page);
  const editor = page.getByTestId("source-editor");
  await expect(editor.locator(".emde-inactive-line")).toContainText("int *off;");
  await expect(page.getByTestId("outline-list").locator("button")).toHaveCount(0);
  await expect(page.getByTestId("toggle-editor-mode")).toHaveCount(0);
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Control+/");
  await expect(editor).toBeVisible();
  await page.keyboard.press("Control+h");
  const bar = page.getByTestId("find-bar");
  await bar.locator("input").first().fill("off");
  await bar.locator("input").last().fill("disabled");
  await bar.getByLabel("全部替换").click();
  await bar.locator("input").last().press("Escape");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Control+z");
  await expect(editor).toContainText("int *off;");
  await page.keyboard.press("Control+y");
  await expect(editor).toContainText("int *disabled;");
  await page.keyboard.press("Control+s");
  await expect.poll(() => page.evaluate(path => JSON.parse(localStorage.getItem("emde:demo-edits")!)[path], file))
    .toBe(source.replace("off", "disabled"));
  await page.reload();
  await expect(editor).toContainText("int *disabled;");
  await expect(editor.locator(".emde-inactive-line")).toHaveCount(1);
  await page.emulateMedia({ media: "print" });
  await expect(page.locator(".emde-print-line")).toHaveCount(7);
  await expect(page.locator(".emde-print-line.emde-inactive-line")).toHaveCount(1);
  await page.emulateMedia({ media: "screen" });
  await page.locator(".emde-tab-title", { hasText: "uart_design.md" }).click();
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await page.getByTestId("toggle-editor-mode").click();
  await expect(editor).toHaveAttribute("data-language", "markdown");
  await page.locator(".emde-tab-title", { hasText: "uart.c" }).click();
  await expect(editor).toHaveAttribute("data-language", "c");
  await page.locator(".emde-tab-title", { hasText: "uart_design.md" }).click();
  await expect(editor).toHaveAttribute("data-language", "markdown");
});

test("source file symbols use the inspector, reference history, F8 and word wrap", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await open(page);
  const editor = page.getByTestId("source-editor");
  await expect(editor.locator(".cm-lineNumbers")).toBeVisible();
  await expect(editor.locator(".cm-foldGutter")).toBeVisible();
  await expect(editor.locator(".emde-rb-0").first()).toBeVisible();
  await expect(editor.locator(".emde-ts-keyword").first()).toBeVisible();
  await page.keyboard.press("Control+Shift+b");
  await expect(page.getByTestId("right-inspector")).toContainText("UartConfig_t");
  const symbol = editor.locator(".cm-line span", { hasText: /^UART_ComputeBrr$/ }).first();
  await symbol.hover();
  await page.keyboard.down("Control");
  await expect(page.getByTestId("ctrl-hover-peek")).toBeVisible();
  await symbol.click();
  await page.keyboard.up("Control");
  await expect(page.getByTestId("context-window")).toContainText("UART_ComputeBrr");
  await symbol.click();
  await page.keyboard.press("Shift+F12");
  const refs = page.getByTestId("references");
  await expect(refs).toContainText("firmware/Core/Inc/uart.h");
  await refs.locator("section", { hasText: "uart.c" }).getByRole("button").first().click();
  await expect(page.getByTestId("context-window").locator(".is-focus-line")).toContainText("UART_ComputeBrr");
  await symbol.click({ button: "right" });
  const menu = page.getByTestId("context-menu");
  await expect(menu).toContainText("查找引用");
  await menu.getByText("自动折行").click();
  await expect(editor.locator(".cm-lineWrapping")).toBeVisible();
  await symbol.click();
  await page.keyboard.press("F8");
  await expect(editor.locator(".emde-f8-mark").first()).toBeVisible();
  await expect(page.getByTestId("f8-highlight-strip")).toContainText("UART_ComputeBrr");
  await page.locator(".emde-f8-chip-label").click();
  await expect(editor.locator(".emde-f8-color-1")).toBeVisible();
  await page.locator(".emde-tab-title", { hasText: "uart_design.md" }).click();
  await expect(page.getByTestId("f8-highlight-strip")).toHaveCount(0);
  await page.locator(".emde-tab-title", { hasText: "uart.c" }).click();
  await expect(editor.locator(".emde-f8-color-1")).toBeVisible();
  await symbol.click();
  await page.keyboard.press("Shift+F8");
  await expect(editor.locator(".emde-f8-mark")).toHaveCount(0);
});

test("source dashboard, pin and preview remain isolated between files and modes", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await open(page);
  const editor = page.getByTestId("source-editor");
  const token = editor.locator(".cm-line span", { hasText: /^0x0000200C$/ }).first();
  const card = page.getByTestId("engineering-dashboard");
  await token.hover();
  await expect(card).toBeVisible();
  const grid = card.getByTestId("bit-inspector");
  const rect = await grid.boundingBox();
  await grid.locator('[data-bit="0"]').click();
  expect(await grid.boundingBox()).toEqual(rect);
  await card.getByTestId("popover-pin-btn").click();
  await token.hover({ modifiers: ["Control"] });
  await expect(page.getByTestId("ctrl-hover-peek")).toHaveCount(0);
  await open(page, "uart.h");
  await expect(card).toBeHidden();
  const macro = editor.locator(".cm-line span", { hasText: /^USART_CR1_INIT$/ }).first();
  await macro.hover();
  await expect(editor.locator(".emde-inactive-line")).toHaveCount(0);
  await expect(page.locator(".emde-number-hover:visible")).toContainText("1U << 13");
  await page.getByTestId("mode-write").click();
  await macro.hover();
  await page.waitForTimeout(350);
  await expect(page.locator(".emde-number-hover:visible")).toHaveCount(0);
  await page.getByTestId("mode-read").click();
  await page.locator(".emde-tab-title", { hasText: "uart.c" }).click();
  await expect(card.locator(".emde-nh-val.kind-dec")).toHaveText("8205");
});

test("external writes, review and dirty close target the correct tab", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await open(page);
  const external = (text: string) => page.evaluate(({ file, text }) => {
    (window as unknown as { __EMDE_MOCK__: { simulateExternalWrite(path: string, body: string): void } })
      .__EMDE_MOCK__.simulateExternalWrite(file, text);
  }, { file, text });
  const editor = page.getByTestId("source-editor");
  await external("int fresh;\r\n");
  await expect(editor).toContainText("int fresh;");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("int local;");
  await external("int remote;\r\n");
  const review = page.getByRole("button", { name: "按块审查" });
  await expect(review).toBeVisible();
  await page.locator(".emde-tab-title", { hasText: "uart_design.md" }).click();
  await review.click();
  await page.getByTestId("hunk-apply-all").click();
  await expect(editor).toContainText("int remote;");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Control+z");
  await expect(editor).toContainText("int local;");
  await page.getByLabel("关闭 uart.c", { exact: true }).click();
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await page.getByTestId("toast-host").getByText("恢复", { exact: true }).click();
  await expect(editor).toContainText("int local;");
  await expect.poll(() => page.evaluate(path => JSON.parse(localStorage.getItem("emde:demo-edits") || "{}")[path], file))
    .toBe("int fresh;\r\nint local;");
});

test("restores the active non-Markdown file and scrolling, with no rendered outline", async ({ page }) => {
  await page.addInitScript(() => {
    if (window !== top || localStorage.getItem("emde:sessions:v1")) return;
    localStorage.setItem("emde:demo-edits", JSON.stringify({
      "src/main.rs": Array.from({ length: 500 }, (_, i) => "fn f" + i + "() {}").join("\n"),
    }));
    localStorage.setItem("emde:sessions:v1", JSON.stringify([{
      root: "/demo-workspace", active: "src/main.rs",
      tabs: [{ path: "README.md", ratio: 0 }, { path: "src/main.rs", ratio: 0.5 }],
    }]));
  });
  await page.goto("/");
  const view = page.getByTestId("source-editor");
  const scroller = view.locator(".cm-scroller");
  const ratio = () => scroller.evaluate(el => el.scrollTop / (el.scrollHeight - el.clientHeight));
  await expect(view).toHaveAttribute("data-language", "rust");
  await expect.poll(ratio).toBeCloseTo(0.5, 1);
  await scroller.evaluate(el => { el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.7; });
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("emde:sessions:v1")!)[0].tabs[1].ratio))
    .toBeCloseTo(0.7, 1);
  await page.reload();
  await expect(page.locator(".emde-tab-title")).toHaveText(["README.md", "main.rs"]);
  await expect.poll(ratio).toBeCloseTo(0.7, 1);
  await page.keyboard.press("Control+k");
  await page.locator(".emde-palette-input-row input").fill("自动折行");
  await page.locator(".emde-palette-item", { hasText: "自动折行" }).click();
  await expect(view.locator(".cm-lineWrapping")).toBeVisible();
});

test("the file tree routes configuration files through the shared theme and fold gutter", async ({ page }) => {
  await page.addInitScript(() => {
    if (window === top) localStorage.setItem("emde:demo-edits", JSON.stringify({
      "board.yaml": "board:\n  name: \"Demo\"\n  clock: 8000\n",
    }));
  });
  await page.goto("/");
  await page.locator(".emde-tree-file", { hasText: "board.yaml" }).click();
  const editor = page.getByTestId("source-editor");
  await expect(editor).toHaveAttribute("data-language", "yaml");
  await expect(editor.locator(".cm-line span", { hasText: "8000" }).first()).toBeVisible();
  await editor.locator(".cm-foldGutter .cm-gutterElement", { hasText: "▾" }).first().click();
  await expect(editor.locator(".cm-foldPlaceholder")).toBeVisible();
  await editor.locator(".cm-foldPlaceholder").click();
  await expect(editor).toContainText("8000");
  await page.getByTestId("mode-proofread").click();
  await expect(editor).toHaveAttribute("data-language", "yaml");
  await expect(page.locator(".ProseMirror")).toHaveCount(0);
});

test("opens, edits and saves raw project files without Markdown conversion", async ({ page }) => {
  const example = "examples/stm32-foc-motor-controller/firmware/Core/Src/can_proto.c";
  const paths = [example, "pins.h", "driver.cpp", "pins.hpp", "main.rs", "run.py", "start.sh",
    "config.json", "pins.yaml", "app.toml", "arm.cmake", "CMakeLists.txt", "boot.s", "startup.S",
    "boot.asm", "flash.ld", "Makefile", "notes.txt"];
  const files = Object.fromEntries(paths.map((path, i) => {
    const eol = i % 2 ? "\r\n" : "\n";
    const text = ["/* *ptr* */", "\t# data 中文", "tail  "].join(eol) + (i % 3 ? eol : "");
    return [path, path === example ? readFileSync(path, "utf8") : text];
  }));
  await page.addInitScript(({ paths, files }) => {
    if (window !== top) return;
    localStorage.setItem("emde:demo-edits", JSON.stringify(files));
    localStorage.setItem("emde:sessions:v1", JSON.stringify([{
      root: "/demo-workspace", active: paths[0], tabs: paths.map(path => ({ path, ratio: 0 })),
    }]));
  }, { paths, files });
  await page.goto("/");
  const editor = page.getByTestId("source-editor");
  await expect(editor).toContainText("/* CRC-8/MAXIM-DOW 多项式 */");
  for (const path of paths) {
    await page.getByText(path.split("/").pop()!, { exact: true }).and(page.locator(".emde-tab-title")).click();
    await expect(editor).toBeVisible();
    await expect(page.locator(".ProseMirror")).toHaveCount(0);
    await editor.locator(".cm-content").click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Control+/");
    await page.keyboard.insertText(" ");
    await page.keyboard.press("Control+s");
    await expect.poll(() => page.evaluate(key =>
      JSON.parse(localStorage.getItem("emde:demo-edits")!)[key], path), { message: path })
      .toBe(" " + files[path]);
  }
});

test("supports unified ASM <-> Linker Script <-> C symbol peek, jump, and references", async ({ page }) => {
  const asmCode = [
    ".type Reset_Handler, %function",
    "Reset_Handler:",
    "    ldr r0, =_estack",
    "    bl  UART_ComputeBrr",
    "    bx  lr",
  ].join("\n");
  const ldCode = [
    "ENTRY(Reset_Handler)",
    "_estack = ORIGIN(RAM) + LENGTH(RAM);",
    "MEMORY {",
    "  RAM (xrw) : ORIGIN = 0x20000000, LENGTH = 128K",
    "}",
  ].join("\n");

  await page.addInitScript(({ asmCode, ldCode }) => {
    if (window !== top) return;
    localStorage.setItem("emde:demo-edits", JSON.stringify({
      "firmware/Core/Startup/startup.S": asmCode,
      "firmware/STM32F407VG_FLASH.ld": ldCode,
    }));
    localStorage.setItem("emde:sessions:v1", JSON.stringify([{
      root: "/demo-workspace",
      active: "firmware/Core/Startup/startup.S",
      tabs: [
        { path: "firmware/Core/Startup/startup.S", ratio: 0 },
        { path: "firmware/STM32F407VG_FLASH.ld", ratio: 0 },
      ],
    }]));
  }, { asmCode, ldCode });

  await page.goto("/");
  const editor = page.getByTestId("source-editor");
  await expect(editor).toHaveAttribute("data-language", "asm");
  await expect(editor).toContainText("Reset_Handler:");

  // 1. Ctrl+Hover on `_estack` inside `.S` shows Linker Script peek with evaluated 0x20020000
  const estackTok = editor.locator(".cm-line span", { hasText: /^_estack$/ }).first();
  await estackTok.hover();
  await page.keyboard.down("Control");
  const peek = page.getByTestId("ctrl-hover-peek");
  await expect(peek).toBeVisible();
  await expect(peek).toContainText("STM32F407VG_FLASH.ld");
  await expect(peek).toContainText("20020000");
  await expect(peek).toContainText("537001984");

  // 2. Ctrl+Click `_estack` jumps right into STM32F407VG_FLASH.ld in the Right Inspector
  await estackTok.click();
  await page.keyboard.up("Control");
  await expect(page.getByTestId("context-window")).toContainText("_estack = ORIGIN(RAM) + LENGTH(RAM);");

  // 3. Ctrl+Click `UART_ComputeBrr` inside `.S` jumps directly to C implementation
  const cSym = editor.locator(".cm-line span", { hasText: /^UART_ComputeBrr$/ }).first();
  await cSym.hover();
  await page.keyboard.down("Control");
  await cSym.click();
  await page.keyboard.up("Control");
  await expect(page.getByTestId("context-window")).toContainText("UART_ComputeBrr");

  // 4. Shift+F12 on `Reset_Handler` finds both `.S` definition and `.ld` ENTRY reference
  const resetTok = editor.locator(".cm-line span", { hasText: /^Reset_Handler:$/ }).first();
  await resetTok.click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+F12");
  const refs = page.getByTestId("references");
  await expect(refs).toContainText("firmware/Core/Startup/startup.S");
  await expect(refs).toContainText("firmware/STM32F407VG_FLASH.ld");
});

test("verifies hover underlines, .L* labels, inline ASM colors, and wrapped reference scrolling", async ({ page }) => {
  const longProse = Array.from(
    { length: 28 },
    (_, i) => `- 第 ${i + 1} 段较长的中文说明文档，用于在较窄的右侧工程分屏中触发多行自动折行布局，确保目标引用行不会停在视口外面。`
  ).join("\n");
  const mdDoc = [
    "# 汇编与引用回归测试",
    "",
    longProse,
    "",
    "```asm",
    "SysTick_Handler PROC",
    "    EXPORT SysTick_Handler",
    "    bge .Lenter_main",
    ".Lenter_main: ; 本地标签",
    "    bl  UndefinedExternalSym",
    "    ENDP",
    "```",
    "",
    "```c",
    "static inline void demo_asm(int raw_val) {",
    "    int primask = 0;",
    '    __asm__ __volatile__("mrs %[pm], primask\\n\\t" : [pm] "=&r"(primask) : [in] "r"(raw_val));',
    "}",
    "```",
  ].join("\n");

  await page.addInitScript(({ mdDoc }) => {
    if (window !== top) return;
    localStorage.setItem("emde:demo-edits", JSON.stringify({ "docs/asm_regress.md": mdDoc }));
    localStorage.setItem("emde:sessions:v1", JSON.stringify([{
      root: "/demo-workspace",
      active: "docs/asm_regress.md",
      tabs: [{ path: "docs/asm_regress.md", ratio: 0 }],
    }]));
  }, { mdDoc });

  await page.goto("/");
  await expect(page.locator(".ProseMirror")).toBeVisible();

  const asmBlock = page.locator('.emde-codeblock-wrapper[data-language="asm"]').first();
  await expect(asmBlock).toContainText("SysTick_Handler PROC");

  // 1. Undefined external symbol MUST NOT show a fake blue Ctrl+Hover underline
  const undefTok = asmBlock.locator(".cm-line span", { hasText: /^UndefinedExternalSym$/ }).first();
  await undefTok.hover();
  await page.keyboard.down("Control");
  await page.waitForTimeout(180);
  await expect(asmBlock.locator(".emde-ctrl-link-hover")).toHaveCount(0);
  await expect(page.getByTestId("ctrl-hover-peek")).toHaveCount(0);
  await page.keyboard.up("Control");

  // 2. GCC inline-asm `[pm]` alias MUST NOT show a Ctrl+Hover underline
  const cBlock = page.locator('.emde-codeblock-wrapper[data-language="c"]').first();
  const pmTok = cBlock.locator(".cm-line span", { hasText: /^pm$/ }).first();
  await pmTok.hover();
  await page.keyboard.down("Control");
  await page.waitForTimeout(150);
  await expect(cBlock.locator(".emde-ctrl-link-hover")).toHaveCount(0);
  await page.keyboard.up("Control");

  // 3. `.Lenter_main` local GAS label gets verified underline & Peek card (`local`)
  const localTok = asmBlock.locator(".cm-line", { hasText: "bge .Lenter_main" }).locator("span", { hasText: ".Lenter_main" }).first();
  await localTok.hover();
  await page.keyboard.down("Control");
  await expect(asmBlock.locator(".emde-ctrl-link-hover")).toContainText(".Lenter_main");
  await expect(page.getByTestId("ctrl-hover-peek")).toContainText("local");
  await page.keyboard.up("Control");

  // 4. Ctrl+Click `SysTick_Handler` inside Markdown ASM block preserves ASM syntax colors in ContextWindowPane
  const sysTickTok = asmBlock.locator(".cm-line span", { hasText: /^SysTick_Handler$/ }).first();
  await sysTickTok.hover();
  await page.keyboard.down("Control");
  await sysTickTok.click();
  await page.keyboard.up("Control");
  const ctxWin = page.getByTestId("context-window");
  await expect(ctxWin).toContainText("SysTick_Handler PROC");
  // Wait for deferred ASM StreamLanguage grammar to attach in ContextWindowPane (not C!)
  await expect(ctxWin.locator(".cm-line").filter({ hasText: "bge .Lenter_main" }).locator("span").first())
    .toHaveCSS("color", await asmBlock.locator(".cm-line").filter({ hasText: "bge .Lenter_main" }).locator("span").first().evaluate(el => getComputedStyle(el).color));

  // 5. Clicking a reference far down a wrapped Markdown file opens in Rendered mode first,
  //    and switching to Source mode (`源码`) MUST scroll the highlighted line into viewport
  await page.getByRole("tab", { name: "引用" }).click();
  const refs = page.getByTestId("references");
  const refRow = refs.locator(".emde-ref-row").filter({ hasText: "EXPORT SysTick_Handler" }).first();
  await expect(refRow).toBeVisible();
  await refRow.click();
  await expect(ctxWin).toBeVisible();
  await expect(ctxWin.getByTestId("ctx-md-rendered")).toBeVisible();
  await ctxWin.getByTestId("ctx-md-mode-source").click();
  const focusLine = ctxWin.locator(".emde-ctx-code .cm-line.is-focus-line").first();
  await expect(focusLine).toContainText("EXPORT SysTick_Handler");
  await expect.poll(async () => {
    return ctxWin.locator(".emde-ctx-code .cm-scroller").evaluate((scroller) => {
      const target = scroller.querySelector(".cm-line.is-focus-line");
      if (!target) return false;
      const sr = scroller.getBoundingClientRect();
      const tr = target.getBoundingClientRect();
      return tr.top >= sr.top - 4 && tr.bottom <= sr.bottom + 4;
    });
  }, { timeout: 3000 }).toBe(true);
});

test("unifies AST inline-asm jump and Markdown fence highlighting/navigation across Source Mode and Sidebar", async ({ page }) => {
  const mdDoc = [
    "# 统一表面与内联汇编符号验证",
    "",
    "普通中文散文说明：不应对正文误触发代码跳转。",
    "",
    "```c",
    "static inline void call_uart_from_asm(int raw_val) {",
    "    int primask = 0;",
    '    __asm__ __volatile__("mrs %[pm], primask\\n\\tbl UART_ComputeBrr\\n\\t" : [pm] "=&r"(primask) : [in] "r"(raw_val));',
    "}",
    "```",
  ].join("\n");

  await page.addInitScript(({ mdDoc }) => {
    if (window !== top) return;
    localStorage.setItem("emde:demo-edits", JSON.stringify({ "docs/unified_surface.md": mdDoc }));
    localStorage.setItem("emde:sessions:v1", JSON.stringify([{
      root: "/demo-workspace",
      active: "docs/unified_surface.md",
      tabs: [{ path: "docs/unified_surface.md", ratio: 0 }],
    }]));
  }, { mdDoc });

  await page.goto("/");
  await expect(page.locator(".ProseMirror")).toBeVisible();

  // 1. In ProseMirror C code block, inline-asm `"bl UART_ComputeBrr"` is driven by AST `role: "symbol"`
  const cBlock = page.locator('.emde-codeblock-wrapper[data-language="c"]').first();
  const inlineAsmCall = cBlock.locator(".cm-line .emde-ts-function", { hasText: /^UART_ComputeBrr$/ }).first();
  await expect(inlineAsmCall).toBeVisible();
  await inlineAsmCall.hover();
  await page.keyboard.down("Control");
  await expect(cBlock.locator(".emde-ctrl-link-hover")).toContainText("UART_ComputeBrr");
  await inlineAsmCall.click();
  await page.keyboard.up("Control");
  const ctxWin = page.getByTestId("context-window");
  await expect(ctxWin).toContainText("firmware/Core/Src/uart.c");

  // 2. Open the `.md` file itself in the Sidebar Context Window via References ->
  //    verify BOTH Rendered mode (read-only ProseMirror) AND Source mode (`源码` with `.emde-ts-*` & jump)!
  await page.getByRole("tab", { name: "引用" }).click();
  const refs = page.getByTestId("references");
  const mdRefRow = refs.locator("section", { hasText: "unified_surface.md" }).locator(".emde-ref-row").first();
  await expect(mdRefRow).toBeVisible();
  await mdRefRow.click();
  await expect(ctxWin).toContainText("docs/unified_surface.md");
  // Default Rendered mode displays real rendered heading + embedded read-only code block
  const renderedPane = ctxWin.getByTestId("ctx-md-rendered");
  await expect(renderedPane).toBeVisible();
  await expect(renderedPane.locator("h1")).toContainText("统一表面与内联汇编符号验证");
  // Switch to Source mode (`源码`) -> fenced C block inside `.md` gets unified `.emde-ts-function` span & Ctrl+Click jump!
  await ctxWin.getByTestId("ctx-md-mode-source").click();
  const ctxMdFn = ctxWin.locator(".emde-ctx-code .cm-line .emde-ts-function", { hasText: /^UART_ComputeBrr$/ }).first();
  await expect(ctxMdFn).toBeVisible();
  await ctxMdFn.hover();
  await page.keyboard.down("Control");
  await expect(ctxWin.locator(".emde-ctx-code .emde-ctrl-link-hover")).toContainText("UART_ComputeBrr");
  await ctxMdFn.click();
  await page.keyboard.up("Control");
  await expect(ctxWin).toContainText("firmware/Core/Src/uart.c");

  // 3. Switch the main editor to Markdown Source Mode -> verify unified `.emde-ts-*` & Ctrl+Click inside fenced C block!
  await page.keyboard.press("Control+/");
  const srcEditor = page.getByTestId("source-editor");
  await expect(srcEditor).toHaveAttribute("data-language", "markdown");
  const srcMdFn = srcEditor.locator(".cm-line .emde-ts-function", { hasText: /^UART_ComputeBrr$/ }).first();
  await expect(srcMdFn).toBeVisible();
  await srcMdFn.hover();
  await page.keyboard.down("Control");
  await expect(srcEditor.locator(".emde-ctrl-link-hover")).toContainText("UART_ComputeBrr");
  await srcMdFn.click();
  await page.keyboard.up("Control");
  await expect(ctxWin).toContainText("firmware/Core/Src/uart.c");
});

test("keeps right sidebar md preview warm across source/render toggles with zero outer scroll shift and lazy off-screen html sandbox", async ({ page }) => {
  const fillerTop = Array.from(
    { length: 18 },
    (_, i) => `顶部段落 ${i + 1}：用于撑开高度，测试侧边栏 Markdown 预览的精确容器内滚动与零外部滚动位移。`
  ).join("\n\n");
  const fillerBottom = Array.from(
    { length: 42 },
    (_, i) => `底部段落 ${i + 1}：确保下方的实时 HTML 沙箱位于视口外，验证按需懒挂载 OOPIF 沙箱不抢占首帧。`
  ).join("\n\n");
  const mdDoc = [
    "# 侧边栏无闪烁与按需沙箱回归",
    "",
    fillerTop,
    "",
    "```c",
    "uint32_t probe_brr(void) {",
    "    return UART_ComputeBrr(84000000U, 115200U);",
    "}",
    "```",
    "",
    fillerBottom,
    "",
    "```html live",
    "<div id=\"sandbox-probe\" style=\"padding:12px;font-family:sans-serif;\">EMDE Lazy Sandbox Ready</div>",
    "```",
  ].join("\n");

  await page.addInitScript(({ mdDoc }) => {
    if (window !== top) return;
    localStorage.setItem("emde:demo-edits", JSON.stringify({ "docs/perf_sidebar.md": mdDoc }));
    localStorage.setItem("emde:sessions:v1", JSON.stringify([{
      root: "/demo-workspace",
      active: "docs/perf_sidebar.md",
      tabs: [{ path: "docs/perf_sidebar.md", ratio: 0 }],
    }]));
  }, { mdDoc });

  await page.goto("/");
  await expect(page.locator(".ProseMirror")).toBeVisible();

  // Trigger symbol context -> References -> click reference inside docs/perf_sidebar.md
  const cBlock = page.locator('.emde-codeblock-wrapper[data-language="c"]').first();
  const symTok = cBlock.locator(".cm-line span", { hasText: /^UART_ComputeBrr$/ }).first();
  await symTok.hover();
  await page.keyboard.down("Control");
  await symTok.click();
  await page.keyboard.up("Control");

  const ctxWin = page.getByTestId("context-window");
  await expect(ctxWin).toContainText("firmware/Core/Src/uart.c");

  await page.getByRole("tab", { name: "引用" }).click();
  const refs = page.getByTestId("references");
  const mdRefRow = refs.locator("section", { hasText: "perf_sidebar.md" }).locator(".emde-ref-row").first();
  await expect(mdRefRow).toBeVisible();
  await mdRefRow.click();

  const renderedPane = ctxWin.getByTestId("ctx-md-rendered");
  await expect(renderedPane).toBeVisible();
  await expect(renderedPane.locator("h1")).toContainText("侧边栏无闪烁与按需沙箱回归");

  // 1. Far off-screen `html live` sandbox inside sidebar preview MUST stay lazy (no eager iframe)
  await page.waitForTimeout(200);
  await expect(renderedPane.locator("iframe.emde-sandbox-iframe")).toHaveCount(0);

  // 2. Mark the live ProseMirror DOM instance and toggle 渲染 -> 源码 -> 渲染 -> 源码 -> 渲染
  await renderedPane.locator(".ProseMirror").evaluate((el) => {
    (el as unknown as { __emdeWarmMark?: string }).__emdeWarmMark = "warm-instance";
  });

  for (let round = 0; round < 2; round++) {
    await ctxWin.getByTestId("ctx-md-mode-source").click();
    await expect(ctxWin.locator(".emde-ctx-code")).toBeVisible();
    await ctxWin.getByTestId("ctx-md-mode-rendered").click();
    await expect(renderedPane).toBeVisible();
  }

  // Exact same ProseMirror DOM instance stayed warm (no teardown/recreate flicker)
  const preservedMark = await renderedPane.locator(".ProseMirror").evaluate(
    (el) => (el as unknown as { __emdeWarmMark?: string }).__emdeWarmMark ?? null
  );
  expect(preservedMark).toBe("warm-instance");

  // Zero scroll shift leaked into outer viewport / main layout / right inspector containers
  const outerScroll = await page.evaluate(() => ({
    winY: window.scrollY,
    winX: window.scrollX,
    mainLayoutTop: document.querySelector(".emde-main-layout")?.scrollTop ?? 0,
    inspectorTop: document.querySelector(".emde-right-inspector")?.scrollTop ?? 0,
  }));
  expect(outerScroll).toEqual({
    winY: 0,
    winX: 0,
    mainLayoutTop: 0,
    inspectorTop: 0,
  });

  // 3. Scrolling `.emde-ctx-md-rendered` to the bottom mounts the lazy HTML sandbox iframe cleanly
  await renderedPane.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(renderedPane.locator("iframe.emde-sandbox-iframe")).toHaveCount(1, { timeout: 4000 });
});
