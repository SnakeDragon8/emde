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
  await expect(
    ctx.locator(".emde-ctx-md-rendered .emde-ctx-focus-block, .emde-ctx-md-rendered .cm-line.is-focus-line")
  ).toContainText(symbol);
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

test("sidebar rendered markdown jumps to exact line and keeps persistent highlight across table rows, nested lists, and code blocks", async ({
  page,
  workspace,
}) => {
  const filler = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => `${prefix} 段落 ${i + 1}：用于撑开页面高度验证精确滚动定位。`).join("\n\n");

  const specMd = [
    "---",
    "title: UART Register Spec",
    "rev: v1.0",
    "---",
    "",
    "",
    "# 1. 概述",
    "紧贴标题的段落，用于检验非空行间隔下的行号零漂移。",
    "",
    filler("顶部", 14),
    "",
    "## 2. 寄存器总表",
    "| 偏移 | 名称 | 说明 |",
    "| --- | --- | --- |",
    "| +0x00 | `REG_CTRL` | 控制寄存器 |",
    "| +0x04 | `UART_ComputeBrr` | 波特率分频计算入口 |",
    "| +0x08 | `REG_STAT` | 状态寄存器 |",
    "",
    filler("中部", 14),
    "",
    "## 3. 详细规则",
    "- 取值约定：",
    "  - 规则一：调用 `UART_ComputeBrr` 之前须确认时钟已稳定。",
    "  - 规则二：列表内嵌参考实现：",
    "",
    "    ```c",
    "    uint32_t nested_helper(uint32_t clk) {",
    "        uint32_t div = UART_ComputeBrr(clk, 115200U);",
    "        return div;",
    "    }",
    "    ```",
    "",
    filler("底部", 14),
    "",
    "## 4. 顶层代码示例",
    "```c",
    "void uart_setup_demo(void) {",
    "    uint32_t pclk = 84000000U;",
    "    uint32_t brr = UART_ComputeBrr(pclk, 921600U);",
    "    (void)brr;",
    "}",
    "```",
  ].join("\n");

  await workspace.writeFile("docs/ref_jump_spec.md", specMd);
  await workspace.setSession([{ path: "docs/ref_jump_spec.md", ratio: 0 }], "docs/ref_jump_spec.md");

  await page.goto("/");
  await expect(page.locator(".ProseMirror")).toBeVisible();

  // Trigger Find References on `UART_ComputeBrr`
  const symChip = page.locator(".ProseMirror code.emde-inline-code", { hasText: /^UART_ComputeBrr$/ }).first();
  await symChip.scrollIntoViewIfNeeded();
  await symChip.click({ button: "right" });
  await page.getByTestId("context-menu").getByRole("button", { name: /查找引用/ }).click();

  const refs = page.getByTestId("references");
  const specSection = refs.locator("section", { hasText: "ref_jump_spec.md" });
  const rows = specSection.locator(".emde-ref-row");
  await expect(rows).toHaveCount(4);

  const ctx = page.getByTestId("context-window");
  const rendered = ctx.getByTestId("ctx-md-rendered");

  const assertVisibleInContainer = async (target: Locator) => {
    await expect(target).toBeVisible();
    await expect
      .poll(async () => {
        return rendered.evaluate((container, el) => {
          if (!(el instanceof HTMLElement)) return { ok: false, scrollTop: container.scrollTop };
          const cRect = container.getBoundingClientRect();
          const eRect = el.getBoundingClientRect();
          const inView = eRect.bottom > cRect.top + 4 && eRect.top < cRect.bottom - 4;
          return { ok: inView && container.scrollTop > 20, scrollTop: container.scrollTop };
        }, await target.elementHandle());
      })
      .toMatchObject({ ok: true });
  };

  // Hit 0: GFM table row (`| +0x04 | \`UART_ComputeBrr\` | 波特率分频计算入口 |`)
  await rows.nth(0).click();
  await expect(rendered).toBeVisible();
  const focusRow = rendered.locator("tr.emde-ctx-focus-block");
  await expect(focusRow).toHaveCount(1);
  await expect(focusRow).toContainText("波特率分频计算入口");
  await expect(focusRow.locator("[data-focus-symbol='true']")).toHaveText("UART_ComputeBrr");
  await assertVisibleInContainer(focusRow);

  // Hit 1: Nested bullet list item (`规则一：调用 UART_ComputeBrr ...`)
  await page.getByRole("tab", { name: "引用" }).click();
  await rows.nth(1).click();
  const focusListPara = rendered.locator("li p.emde-ctx-focus-block");
  await expect(focusListPara).toHaveCount(1);
  await expect(focusListPara).toContainText("规则一：调用");
  await expect(focusListPara.locator("[data-focus-symbol='true']")).toHaveText("UART_ComputeBrr");
  await assertVisibleInContainer(focusListPara);

  // Hit 2: Nested fenced C block inside bullet list (`uint32_t div = UART_ComputeBrr(...)`)
  await page.getByRole("tab", { name: "引用" }).click();
  await rows.nth(2).click();
  const nestedCodeLine = rendered.locator(".cm-line.is-focus-line");
  await expect(nestedCodeLine).toHaveCount(1);
  await expect(nestedCodeLine).toContainText("uint32_t div = UART_ComputeBrr(clk, 115200U);");
  await expect(nestedCodeLine.locator("[data-focus-symbol='true']")).toHaveText("UART_ComputeBrr");
  await assertVisibleInContainer(nestedCodeLine);

  // Hit 3: Top-level fenced C block at bottom (`uint32_t brr = UART_ComputeBrr(pclk, 921600U);`)
  await page.getByRole("tab", { name: "引用" }).click();
  await rows.nth(3).click();
  const topCodeLine = rendered.locator(".cm-line.is-focus-line");
  await expect(topCodeLine).toHaveCount(1);
  await expect(topCodeLine).toContainText("uint32_t brr = UART_ComputeBrr(pclk, 921600U);");
  await expect(topCodeLine.locator("[data-focus-symbol='true']")).toHaveText("UART_ComputeBrr");
  await assertVisibleInContainer(topCodeLine);

  // Persistent highlight survives after flash animation settles + across 渲染 -> 源码 -> 渲染 toggles
  await page.waitForTimeout(1500);
  await expect(topCodeLine).toBeVisible();
  const bg = await topCodeLine.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(bg).not.toBe("rgba(0, 0, 0, 0)");

  await ctx.getByTestId("ctx-md-mode-source").click();
  await expect(ctx.locator(".emde-ctx-code .cm-line.is-focus-line")).toContainText("921600U");
  await ctx.getByTestId("ctx-md-mode-rendered").click();
  await expect(rendered.locator(".cm-line.is-focus-line")).toContainText("921600U");
  await assertVisibleInContainer(rendered.locator(".cm-line.is-focus-line"));
});
