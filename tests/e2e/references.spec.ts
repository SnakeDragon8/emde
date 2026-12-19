import { expect, test, type Locator } from "./fixtures";

test("find references from code, source and inline code with keyboard and context menu", async ({ page }) => {
  await page.goto("/");
  await page.locator(".emde-tree-file", { hasText: "code_semantics_demo.md" }).click();
  const results = page.getByTestId("references");
  const symbol = "UART_ComputeBrr";
  const code = page.locator(".cm-line span", { hasText: /^UART_ComputeBrr$/ }).first();
  const inline = page.locator(".emde-inline-code", { hasText: symbol }).first();
  const ctx = page.getByTestId("context-window");
  const source = ctx.locator(".cm-line span", { hasText: /^UART_ComputeBrr$/ }).first();
  for (const target of [code, source, inline]) {
    for (const menu of [false, true]) {
      await invoke(target, menu);
      await expect(results.locator("mark").first()).toHaveText(symbol);
      await expect(results).toContainText("docs/code_semantics_demo.md");
      await expect(results).toContainText("firmware/Core/Inc/uart.h");
      const file = results.locator("section", { has: page.locator('[title="firmware/Core/Src/uart.c"]') });
      const row = file.getByRole("button").first();
      const line = await row.getAttribute("data-line");
      await row.click();
      await expect(ctx.locator('.is-focus-line[data-line="' + line + '"]')).toContainText(symbol);
    }
  }
  await page.getByRole("tab", { name: "引用" }).click();
  await results.locator("section", { hasText: "docs/code_semantics_demo.md" }).getByRole("button").first().click();
  await expect(ctx.locator(".is-focus-line")).toContainText(symbol);
  await page.getByTestId("mode-write").click();
  await inline.click();
  await page.keyboard.press("Shift+F12");
  await expect(page.getByTestId("right-inspector")).toHaveCount(0);
  await inline.click({ button: "right" });
  await expect(page.getByTestId("context-menu")).toBeVisible();
  await expect(page.getByTestId("context-menu")).not.toContainText("查找引用");

  // Auto-appear & auto-sync `引用` tab on Ctrl+Click + screenshot preservation on Alt / blur
  await page.keyboard.press("Escape");
  await page.getByTestId("mode-read").click();
  const macroSym = page.locator(".ProseMirror code.emde-inline-code", { hasText: /^USART_CR1_INIT$/ }).first();
  await macroSym.scrollIntoViewIfNeeded();
  await macroSym.hover();
  await page.keyboard.down("Control");
  await expect(page.getByTestId("ctrl-hover-peek")).toBeVisible();
  // Simulate QQ screenshot chord (Alt while holding Ctrl + external window blur)
  await page.keyboard.down("Alt");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(page.getByTestId("ctrl-hover-peek")).toBeVisible();
  await expect(page.locator("html")).toHaveClass(/emde-ctrl-pressed/);
  await page.keyboard.up("Alt");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTestId("ctrl-hover-peek")).toHaveCount(0);
  await page.keyboard.up("Control");

  // Ctrl+Click `USART_CR1_INIT` -> `引用` tab auto-appears & auto-updates from `UART_ComputeBrr` to `USART_CR1_INIT`
  await macroSym.click({ modifiers: ["Control"] });
  await expect(ctx).toContainText("USART_CR1_INIT");
  const refTab = page.getByRole("tab", { name: "引用" });
  await expect(refTab).toBeVisible();
  await refTab.click();
  await expect(results.locator("mark").first()).toHaveText("USART_CR1_INIT");

  async function invoke(target: Locator, menu: boolean) {
    await target.click({ button: menu ? "right" : "left" });
    if (menu) {
      const action = page.getByTestId("context-menu").getByRole("button", { name: /查找引用/ });
      await expect(action.locator("span")).toHaveText("查找引用");
      await expect(action.locator("kbd")).toHaveText("Shift+F12");
      await action.click();
    } else await page.keyboard.press("Shift+F12");
  }
});
