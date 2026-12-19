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
