import { test, expect, type Locator } from "./fixtures";

test("drag reorders tabs without activation and persists the new session order", async ({ page }) => {
  await page.goto("/");
  const tabs = page.locator(".emde-tab");
  const titles = tabs.locator(".emde-tab-title");
  const files = ["uart_design.md", "protocol_and_tables.md", "code_semantics_demo.md"];
  await expect(titles).toHaveText(files.slice(0, 1));
  for (const name of files.slice(1)) {
    await page.locator(".emde-tree-file", { hasText: name }).click();
  }
  await expect(titles).toHaveText(files);
  const target = (await tabs.last().boundingBox())!;
  await tabs.first().hover();
  await page.mouse.down();
  await page.mouse.move(target.x + target.width - 12, target.y + 12, { steps: 10 });
  await page.mouse.up();
  const moved = [files[1], files[2], files[0]];
  await expect(titles).toHaveText(moved);
  await expect(page.locator(".emde-tab.active")).toContainText(files[2]);
  await page.reload();
  await expect(titles).toHaveText(moved);
  await expect(page.locator(".emde-tab.active")).toContainText(files[2]);
  await expect(page.locator(".emde-tabs-drag-spacer[data-tauri-drag-region]")).toBeVisible();
  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await tabs.last().click({ button: "right" });
  await expect(page.getByTestId("context-menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await tabs.last().locator(".emde-tab-close").click();
  await expect(titles).toHaveText(moved.slice(0, 2));
  await page.setViewportSize({ width: 900, height: 780 });
  const strip = page.getByRole("tablist");
  await strip.hover();
  await page.mouse.wheel(0, 220);
  await expect.poll(() => strip.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
});

test("Tauri window actions stay separate from tab gestures", async ({ page }) => {
  await page.addInitScript(() => {
    const paths = ["one.md", "another-tab.md"];
    const root = "D:/demo";
    localStorage.setItem("emde:sessions:v1", JSON.stringify([{
      root, active: paths[0], tabs: paths.map(path => ({ path, ratio: 0 })),
    }]));
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        unregisterCallback: () => {},
        invoke: async (command: string) => {
          switch (command) {
            case "open_workspace": return { workspaceRoot: root, config: {}, hasConfig: false };
            case "list_workspace_tree": return paths.map(name => ({ name, relPath: name, isDir: false, children: [] }));
            case "read_markdown_file": return "# Demo";
            case "stat_workspace_file": return { exists: true, mtimeMs: 0 };
            case "get_code_engine_status": return { mode: "static-fallback" };
            case "plugin:window|is_maximized": return false;
            case "plugin:window|start_dragging":
            case "plugin:window|toggle_maximize":
              document.body.dataset.actions = (document.body.dataset.actions ?? "") + command.split("|")[1];
              return;
            default: return [];
          }
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    });
  });
  await page.goto("/");
  await expect(page.getByTestId("window-controls")).toBeVisible();
  const tabs = page.locator(".emde-tab");
  await expect(tabs).toHaveCount(2);
  await tabs.last().dragTo(tabs.first(), { targetPosition: { x: 8, y: 12 } });
  await expect(tabs.first()).toContainText("another-tab.md");
  await tabs.first().dblclick();
  const actions = () => page.evaluate(() => document.body.dataset.actions ?? "");
  expect(await actions()).toBe("");
  await page.locator(".emde-tabs-drag-spacer[data-tauri-drag-region]").dblclick();
  expect(await actions()).toBe("toggle_maximize");
  await page.getByTestId("topbar").click({ position: { x: 3, y: 3 } });
  expect(await actions()).toBe("toggle_maximize");
  await page.locator(".emde-topbar-left").dispatchEvent("mousedown", { button: 0, detail: 1 });
  expect(await actions()).toBe("toggle_maximizestart_dragging");
});

test("pointer navigation, wheel and keyboard keep a single active command in view", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".emde-tab.active")).toBeVisible();
  await page.keyboard.press("Control+k");
  const list = page.locator(".emde-palette-list");
  const rows = list.locator("button");
  const active = list.locator(".active");
  await rows.nth(2).hover();
  await expect(active).toHaveAttribute("data-index", "2");
  await page.mouse.wheel(0, 330);
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(200);
  await rows.nth(12).hover();
  await expect(active).toHaveAttribute("data-index", "12");
  for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowUp");
  await expect(active).toHaveAttribute("data-index", "0");
  await expect(active).toBeInViewport({ ratio: 1 });
  for (let i = 0; i < 16; i++) await page.keyboard.press("ArrowDown");
  await expect(active).toHaveAttribute("data-index", "16");
  await expect(active).toBeInViewport({ ratio: 1 });
  const query = page.locator(".emde-palette-input-row input");
  // Whitespace keeps the same command array, but should reset both the
  // highlighted row and the keyboard action to the top.
  await query.fill(" ");
  await expect(active).toHaveAttribute("data-index", "0");
  await expect(active).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowDown");
  await expect(active).toHaveAttribute("data-index", "1");
  await query.fill("打印");
  await expect(active).toHaveAttribute("data-index", "0");
  await expect(active).toBeInViewport();
});

for (const theme of ["light", "sepia", "dark"]) {
  test(`math resize and zero-reflow live preview in ${theme}`, async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".emde-tab.active")).toBeVisible();
    await page.getByTestId("topbar-more-btn").click();
    await page.locator(".emde-more-seg-btn").nth(["light", "sepia", "dark"].indexOf(theme)).click();
    await page.keyboard.press("Escape");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    for (const kind of ["inline", "block"]) {
      const formula = page.locator(".emde-math-" + kind).first();
      await formula.dblclick();
      const editor = page.getByTestId("math-editor-popover");
      const input = editor.locator("textarea, input");
      const highlight = editor.getByTestId("math-editor-highlight");
      const copy = editor.getByTestId("math-editor-copy-btn");
      await expect(input).toBeFocused();
      await expect(highlight.locator(".emde-latex-cmd").first()).toBeVisible();
      const before = (await editor.boundingBox())!;
      const anchor = await formula.boundingBox();
      expect((await copy.boundingBox())!.x).toBeGreaterThan(await input.evaluate(el => el.getBoundingClientRect().right));
      await editor.locator(".emde-math-resize").hover();
      await page.mouse.down();
      await page.mouse.move(before.x + before.width + 60, before.y + before.height + 54, { steps: 6 });
      await page.mouse.up();
      await expect(input).toBeFocused();
      const resized = (await editor.boundingBox())!;
      expect(resized.width).toBeGreaterThan(before.width + 48);
      expect(resized.height).toBeGreaterThan(before.height + 40);
      await input.fill("\\frac{x^2 + y^2}{100} = 1");
      await expect(highlight.locator(".emde-latex-cmd")).toContainText("\\frac");
      await expect(highlight.locator(".emde-rb-0").first()).toBeVisible();
      await expect(highlight.locator(".emde-latex-number").first()).toContainText("2");
      await expect(formula.locator(".emde-math-live .katex")).toBeVisible();
      expect(await formula.boundingBox()).toEqual(anchor);
      expect(await editor.boundingBox()).toEqual(resized);
      await copy.click();
      await expect(input).toBeFocused();
      if (kind === "block") {
        await page.setViewportSize({ width: 700, height: 410 });
        await expect.poll(() => editor.evaluate(el => {
          const r = el.getBoundingClientRect();
          return r.left >= 12 && r.top >= 46 && r.right <= innerWidth - 12 && r.bottom <= innerHeight - 12;
        })).toBe(true);
        await page.keyboard.press("Control+Enter");
        await expect(formula.locator("annotation")).toContainText("100");
      } else {
        await page.keyboard.press("Escape");
        await expect(formula.locator("annotation")).not.toContainText("100");
      }
      await expect(editor).toHaveCount(0);
    }
  });
}

async function checkAlignment(card: Locator) {
  const xs = await card.locator(".emde-nh-val").evaluateAll(values => values.map(el => {
    const range = document.createRange();
    range.selectNodeContents(el.querySelector(".emde-nh-digits, .emde-nh-nib") ?? el);
    return { boxX: el.getBoundingClientRect().x, textX: range.getBoundingClientRect().x };
  }));
  expect(xs.length).toBeGreaterThanOrEqual(3);
  const textXs = xs.map(item => item.textX);
  expect(Math.max(...textXs) - Math.min(...textXs)).toBeLessThan(1);
  // Ensure DEC/HEX/BIN all start flush-left at the value column with zero artificial empty gap
  for (const item of xs) {
    expect(Math.abs(item.textX - item.boxX)).toBeLessThan(1.5);
  }
}

test("held Ctrl, pinned dashboard, fast bit flips and clean decimal copy", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (value: string) => { document.body.dataset.copied = value; } },
    });
  });
  await page.goto("/");
  const token = page.locator(".cm-line span", { hasText: /^0x0000200C$/ }).first();
  await token.hover();
  await page.keyboard.down("Control");
  const peek = page.getByTestId("ctrl-hover-peek");
  await expect(peek).toBeVisible();
  await checkAlignment(peek);
  await token.click();
  const card = page.getByTestId("engineering-dashboard");
  await expect(card).toBeVisible();
  await token.hover({ position: { x: 6, y: 6 } });
  await page.waitForTimeout(310);
  await expect(peek).toHaveCount(0);
  await page.keyboard.up("Control");
  const grid = card.getByTestId("bit-inspector");
  const before = await grid.boundingBox();
  const bit = (n: number) => grid.locator('[data-bit="' + n + '"]');
  await bit(31).click();
  await expect(card.locator(".emde-nh-val.kind-i32")).toBeVisible();
  expect(await grid.boundingBox()).toEqual(before);
  await checkAlignment(card);
  await bit(31).click();
  for (const n of [0, 1, 2, 3, 8, 9, 12, 15]) {
    const box = (await bit(n).boundingBox())!;
    await page.mouse.click(box.x + 8, box.y + 8);
    await expect(card.getByTestId("bit-readout")).toHaveText("Bit " + n + " · 0x" + (1 << n).toString(16).toUpperCase());
    expect(await grid.boundingBox()).toEqual(before);
  }
  const expected = String(0x200c ^ 0x930f);
  await expect(card.locator(".emde-nh-val.kind-dec")).toHaveText(expected);
  await card.getByTestId("popover-pin-btn").click();
  await page.keyboard.down("Control");
  await token.hover();
  await page.waitForTimeout(310);
  await expect(peek).toHaveCount(0);
  await page.keyboard.up("Control");
  await card.locator(".emde-nh-row.kind-hex").click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", "0x0000B303");
  await card.locator(".emde-nh-row.kind-dec").click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", expected);
  await card.getByTestId("popover-pin-btn").click();
  await token.hover();
  await page.keyboard.down("Control");
  await expect(peek).toBeVisible();
  await page.keyboard.up("Control");
});

test("#include header supports Ctrl+Hover peek, Ctrl+Click inspector jump and context menu without references", async ({ page }) => {
  await page.addInitScript(() => {
    if (window !== top) return;
    localStorage.setItem("emde:demo-edits", JSON.stringify({
      "firmware/Core/Src/uart.c": '#include "uart.h"\n\nvoid UART_Test(void) {\n#if 0\n  int dead_branch = 1;\n#endif\n}\n',
    }));
  });
  await page.goto("/");
  await page.locator(".emde-tree-file", { hasText: "code_semantics_demo.md" }).click();
  const mdInclude = page.locator(".cm-line span", { hasText: /"uart\.h"/ }).first();
  await mdInclude.scrollIntoViewIfNeeded();
  await mdInclude.hover();
  await page.keyboard.down("Control");
  const mdHoverLink = page.locator(".emde-ctrl-link-hover");
  await expect(mdHoverLink).toHaveText("uart.h");
  const peek = page.getByTestId("ctrl-hover-peek");
  await expect(peek).toBeVisible();
  await expect(peek).toContainText("#include");
  await expect(peek).toContainText("firmware/Core/Inc/uart.h");
  await mdHoverLink.click();
  await page.keyboard.up("Control");
  const ctx = page.getByTestId("context-window");
  await expect(ctx).toBeVisible();
  await expect(ctx).toContainText("firmware/Core/Inc/uart.h");
  await expect(ctx).toContainText("EMDE_SAMPLE_UART_H");
  // Header guard `#ifndef EMDE_SAMPLE_UART_H` must NOT falsely dim uart.h
  await expect(ctx.locator(".emde-ctx-code .cm-line.emde-inactive-line")).toHaveCount(0);
  // Context Window shares unified CM6 fold gutter and F8 highlights!
  await expect(ctx.locator(".emde-ctx-code .cm-foldGutter")).toBeVisible();
  // References must NOT auto-open or appear for #include headers
  await expect(page.getByRole("tab", { name: "引用" })).toHaveCount(0);

  // Right-clicking #include header shows "在侧栏查看" without "查找引用"
  await mdInclude.click({ button: "right" });
  const menu = page.getByTestId("context-menu");
  await expect(menu).toBeVisible();
  await expect(menu).toContainText("在侧栏查看");
  await expect(menu).not.toContainText("查找引用");
  await page.keyboard.press("Escape");

  // Also works identically in direct C source file tabs and never triggers Shift+F12 references
  await page.keyboard.press("Control+k");
  await page.keyboard.insertText("uart.c");
  await page.locator(".emde-palette-item").filter({ hasText: "uart.c" }).first().click();
  const srcEditor = page.getByTestId("source-editor");
  await expect(srcEditor).toBeVisible();
  // Inspecting UART_Test in Context Window must dim its `#if 0` branch identically to the main editor
  const fnTok = srcEditor.locator(".cm-line span", { hasText: /^UART_Test$/ }).first();
  await fnTok.click({ modifiers: ["Control"] });
  await expect(ctx).toContainText("dead_branch");
  const inactiveCtxLine = ctx.locator(".emde-ctx-code .cm-line.emde-inactive-line", { hasText: "dead_branch" });
  await expect(inactiveCtxLine).toBeVisible();
  await expect(inactiveCtxLine).toHaveCSS("opacity", "0.42");
  // F8 highlighting inside Context Window uses the exact shared F8 mark extension
  await ctx.locator(".emde-ctx-code .cm-line span", { hasText: /^UART_Test$/ }).first().click();
  await page.keyboard.press("F8");
  await expect(ctx.locator(".emde-ctx-code .emde-f8-mark", { hasText: "UART_Test" })).toBeVisible();
  await page.keyboard.press("Shift+F8");
  await expect(ctx.locator(".emde-ctx-code .emde-f8-mark")).toHaveCount(0);

  const srcInclude = srcEditor.locator(".cm-line span", { hasText: /"uart\.h"/ }).first();
  await srcInclude.hover();
  await page.keyboard.down("Control");
  const srcHoverLink = srcEditor.locator(".emde-ctrl-link-hover");
  await expect(srcHoverLink).toHaveText("uart.h");
  await expect(peek).toBeVisible();
  await expect(peek).toContainText("firmware/Core/Inc/uart.h");
  await srcHoverLink.click();
  await page.keyboard.up("Control");
  await expect(ctx).toContainText("firmware/Core/Inc/uart.h");
  await srcInclude.click();
  await page.keyboard.press("Shift+F12");
  await expect(page.getByTestId("references")).toHaveCount(0);
});

test("Markdown links stay editable on plain click and open workspace tabs or external URLs on Ctrl+Click and context menu", async ({ page }) => {
  await page.addInitScript(() => {
    if (window !== top) return;
    localStorage.setItem("emde:demo-edits", JSON.stringify({
      "README.md": [
        "# 导航测试",
        "",
        "1. [查看语义示例](./docs/code_semantics_demo.md)",
        "2. [查看驱动源码](./firmware/Core/Src/uart.c)",
        "3. [缺失文档](./docs/missing_doc.md)",
        "4. [外部文档](https://example.com/emde)",
        "",
      ].join("\n"),
    }));
    window.open = ((url?: string | URL) => {
      document.body.dataset.openedUrl = String(url ?? "");
      return null;
    }) as typeof window.open;
  });
  await page.goto("/");
  await page.locator(".emde-tree-file", { hasText: "README.md" }).click();
  await expect(page.locator(".emde-tab.active")).toContainText("README.md");

  // Plain left click keeps editing without navigating
  const mdLink = page.locator(".ProseMirror a", { hasText: "查看语义示例" });
  await mdLink.click();
  await expect(page.locator(".emde-tab.active")).toContainText("README.md");

  // Ctrl+Click workspace Markdown link opens it as a main editor tab
  await mdLink.click({ modifiers: ["Control"] });
  await expect(page.locator(".emde-tab.active")).toContainText("code_semantics_demo.md");

  // Ctrl+Click workspace C source link opens it as a main source-editor tab
  await page.locator(".emde-tab", { hasText: "README.md" }).click();
  await page.locator(".ProseMirror a", { hasText: "查看驱动源码" }).click({ modifiers: ["Control"] });
  await expect(page.locator(".emde-tab.active")).toContainText("uart.c");
  await expect(page.getByTestId("source-editor")).toBeVisible();

  // Ctrl+Click missing local link shows a calm warning toast without breaking current tab
  await page.locator(".emde-tab", { hasText: "README.md" }).click();
  await page.locator(".ProseMirror a", { hasText: "缺失文档" }).click({ modifiers: ["Control"] });
  await expect(page.locator(".emde-tab.active")).toContainText("README.md");
  await expect(page.getByTestId("toast-host")).toContainText("找不到文件：docs/missing_doc.md");

  // Right-click external link offers "打开链接" and opens externally
  await page.locator(".ProseMirror a", { hasText: "外部文档" }).click({ button: "right" });
  const menu = page.getByTestId("context-menu");
  await expect(menu).toBeVisible();
  await menu.getByRole("button", { name: /^打开链接/ }).click();
  await expect(page.locator("body")).toHaveAttribute("data-opened-url", "https://example.com/emde");
});
