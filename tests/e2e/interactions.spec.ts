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
  await expect(page.getByTestId("topbar-drag-spacer")).toBeVisible();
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
            case "open_workspace_bundle":
              return {
                status: "loaded",
                discovery: { workspaceRoot: root, config: {}, hasConfig: false },
                tree: paths.map(name => ({ name, relPath: name, isDir: false, children: [] })),
                files: Object.fromEntries(paths.map(name => [name, "# Demo"])),
              };
            case "list_workspace_tree": return paths.map(name => ({ name, relPath: name, isDir: false, children: [] }));
            case "analyze_code_syntax": return { spans: [], folds: [] };
            case "read_markdown_file": return "# Demo";
            case "stat_workspace_file": return { exists: true, mtimeMs: 0 };
            case "get_code_engine_status": return { mode: "static-fallback" };
            case "plugin:window|is_maximized": return false;
            case "plugin:window|start_dragging":
            case "plugin:window|toggle_maximize":
            case "plugin:window|internal_toggle_maximize":
              document.body.dataset.actions =
                (document.body.dataset.actions ? document.body.dataset.actions + "," : "") +
                command.split("|")[1];
              return;
            default: return [];
          }
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    });
    // Mirror Tauri v2's real injected `drag.js` document listener so any accidental
    // `data-tauri-drag-region` dual-trigger would immediately fail this test!
    document.addEventListener("mousedown", (e) => {
      if (e.button === 0 && (e.detail === 1 || e.detail === 2)) {
        const el = e.target as HTMLElement | null;
        if (el?.hasAttribute("data-tauri-drag-region")) {
          const cmd = e.detail === 2 ? "internal_toggle_maximize" : "start_dragging";
          (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string) => void } })
            .__TAURI_INTERNALS__.invoke("plugin:window|" + cmd);
        }
      }
    });
  });
  await page.goto("/");
  await expect(page.getByTestId("window-controls")).toBeVisible();
  // Zero `data-tauri-drag-region` attributes on TopBar prevents double-toggle with Tauri `drag.js`
  await expect(page.locator("[data-tauri-drag-region]")).toHaveCount(0);

  const tabs = page.locator(".emde-tab");
  await expect(tabs).toHaveCount(2);
  await tabs.last().dragTo(tabs.first(), { targetPosition: { x: 8, y: 12 } });
  await expect(tabs.first()).toContainText("another-tab.md");
  await tabs.first().dblclick();
  const actions = () => page.evaluate(() => document.body.dataset.actions ?? "");
  expect(await actions()).toBe("");

  // Stationary single click on titlebar blank area NEVER enters Win32 modal drag loop
  const spacer = page.getByTestId("topbar-drag-spacer");
  await spacer.click();
  expect(await actions()).toBe("");

  // Double-click toggles maximize EXACTLY ONCE (no double-fire bounce!)
  await spacer.dblclick();
  expect(await actions()).toBe("toggle_maximize");

  // Rapid consecutive clicks (3rd = no-op, 4th = toggle once, 5th = no-op, 6th = toggle once)
  await spacer.dispatchEvent("mousedown", { button: 0, detail: 3 });
  await spacer.dispatchEvent("mouseup", { button: 0, detail: 3 });
  expect(await actions()).toBe("toggle_maximize");
  await spacer.dispatchEvent("mousedown", { button: 0, detail: 4 });
  await spacer.dispatchEvent("mouseup", { button: 0, detail: 4 });
  expect(await actions()).toBe("toggle_maximize,toggle_maximize");
  await spacer.dispatchEvent("mousedown", { button: 0, detail: 5 });
  await spacer.dispatchEvent("mouseup", { button: 0, detail: 5 });
  await spacer.dispatchEvent("mousedown", { button: 0, detail: 6 });
  await spacer.dispatchEvent("mouseup", { button: 0, detail: 6 });
  expect(await actions()).toBe("toggle_maximize,toggle_maximize,toggle_maximize");

  // Actual drag (>= 4px movement while holding primary button) invokes start_dragging ONCE
  const leftBar = page.locator(".emde-topbar-left");
  const box = (await leftBar.boundingBox())!;
  await leftBar.dispatchEvent("mousedown", {
    button: 0,
    buttons: 1,
    detail: 1,
    screenX: Math.round(box.x + 2),
    screenY: Math.round(box.y + 4),
  });
  await page.evaluate(
    ({ x, y }) => {
      window.dispatchEvent(
        new MouseEvent("mousemove", { button: 0, buttons: 1, screenX: x + 12, screenY: y + 4 })
      );
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, buttons: 0 }));
    },
    { x: Math.round(box.x + 2), y: Math.round(box.y + 4) }
  );
  expect(await actions()).toBe("toggle_maximize,toggle_maximize,toggle_maximize,start_dragging");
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
      const inputFontPx = await input.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
      const hlFontPx = await highlight.locator(".emde-math-hl-content").evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
      expect(inputFontPx).toBeGreaterThanOrEqual(15);
      expect(Math.abs(inputFontPx - hlFontPx)).toBeLessThan(0.1);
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

test("#include header supports Ctrl+Hover peek, Ctrl+Click inspector jump and context menu without references", async ({ page, workspace }) => {
  await workspace.writeFile(
    "firmware/Core/Src/uart.c",
    '#include "uart.h"\n\nvoid UART_Test(void) {\n#if 0\n  int dead_branch = 1;\n#endif\n}\n'
  );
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

test("Markdown links stay editable on plain click and open workspace tabs or external URLs on Ctrl+Click and context menu", async ({ page, workspace }) => {
  await workspace.writeFile(
    "README.md",
    [
      "# 导航测试",
      "",
      "1. [查看语义示例](./docs/code_semantics_demo.md)",
      "2. [查看驱动源码](./firmware/Core/Src/uart.c)",
      "3. [缺失文档](./docs/missing_doc.md)",
      "4. [外部文档](https://example.com/emde)",
      "",
    ].join("\n")
  );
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

test("Dark theme fixes sandbox button text inheritance and adapts light HTML & SVG diagrams with live toggles", async ({ page, workspace }) => {
  const pngData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  await page.route("**/topology.svg", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80"><rect width="240" height="80" fill="#ffffff"/><text x="20" y="45" fill="#0f172a">Topology</text></svg>',
    })
  );

  await workspace.writeFile(
    "README.md",
    [
      "# 暗黑适配测试",
      "",
      "```html live",
      "<!DOCTYPE html><html><head><style>body{background:transparent;color:var(--emde-fg,#1e293b);padding:8px}.seg{background:rgba(37,99,235,0.12);border:1px solid #2563eb;padding:6px 10px}</style></head><body><button class=\"seg\">CCMRAM 热点</button></body></html>",
      "```",
      "",
      "```html live",
      "<!DOCTYPE html><html><head><style>body{background:#ffffff;color:#0f172a;padding:8px}</style></head><body><div>Light-only HTML Card</div></body></html>",
      "```",
      "",
      "![硬件拓扑图](./assets/topology.svg)",
      "",
      `![实拍截图](${pngData})`,
      "",
    ].join("\n")
  );
  await page.addInitScript(() => {
    if (window !== top) return;
    localStorage.setItem("emde:theme", "dark");
  });

  await page.goto("/");
  await page.locator(".emde-tree-file", { hasText: "README.md" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  // 1) EMDE-aware dark HTML sandbox: native dark mode, button inherits light --emde-fg (never black), no toggle clutter
  const iframes = page.locator("iframe.emde-sandbox-iframe");
  await expect(iframes).toHaveCount(2);
  await expect(iframes.nth(0)).toHaveAttribute("data-dark-adapt", "native");
  const bodyColor = await page.evaluate(() => getComputedStyle(document.body).color);
  const btnColor = await iframes.nth(0).contentFrame().locator("button.seg").evaluate((el) => getComputedStyle(el).color);
  expect(btnColor).toBe(bodyColor);
  const firstBlock = page.locator(".emde-codeblock-wrapper").nth(0);
  await expect(firstBlock.getByTestId("sandbox-dark-adapt-btn")).toBeHidden();

  // 2) External light-only HTML sandbox: auto-inverted in dark mode + hover button toggles to original
  await expect(iframes.nth(1)).toHaveAttribute("data-dark-adapt", "invert");
  const filterBefore = await iframes.nth(1).evaluate((el) => getComputedStyle(el).filter);
  expect(filterBefore).toContain("invert(");
  const secondBlock = page.locator(".emde-codeblock-wrapper").nth(1);
  await secondBlock.hover();
  const sandboxToggle = secondBlock.getByTestId("sandbox-dark-adapt-btn");
  await expect(sandboxToggle).toBeVisible();
  await sandboxToggle.click();
  await expect(iframes.nth(1)).toHaveAttribute("data-dark-adapt", "original");

  // 3) Markdown images: SVG defaults to invert, PNG defaults to dim; Lightbox & right-click stay in sync
  const svgImg = page.locator('img.emde-inline-image[alt="硬件拓扑图"]');
  const pngImg = page.locator('img.emde-inline-image[alt="实拍截图"]');
  await expect(svgImg).toHaveAttribute("data-dark-adapt", "invert");
  await expect(pngImg).toHaveAttribute("data-dark-adapt", "dim");
  const svgFilter = await svgImg.evaluate((el) => getComputedStyle(el).filter);
  expect(svgFilter).toContain("invert(");

  // Double-click SVG -> Lightbox opens inverted with full-viewport stage, pan/zoom & live toggle
  await svgImg.dblclick();
  const lightbox = page.getByTestId("image-lightbox");
  await expect(lightbox).toBeVisible();
  const stageBox = await lightbox.getByTestId("lightbox-stage").boundingBox();
  expect(stageBox?.width ?? 0).toBeGreaterThanOrEqual(1400);
  expect(stageBox?.height ?? 0).toBeGreaterThanOrEqual(850);

  const lbImg = lightbox.locator("img");
  await expect(lbImg).toHaveAttribute("data-dark-adapt", "invert");

  // Zoom in and drag-to-pan across the full viewport without closing
  await lightbox.getByLabel("放大").click();
  await lightbox.getByLabel("放大").click();
  const imgBox = await lbImg.boundingBox();
  expect(imgBox).not.toBeNull();
  const cx = imgBox!.x + imgBox!.width / 2;
  const cy = imgBox!.y + imgBox!.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 120, cy + 60, { steps: 6 });
  await page.mouse.up();
  await expect(lightbox).toBeVisible();
  expect(Math.abs(Number(await lbImg.getAttribute("data-offset-x")))).toBeGreaterThanOrEqual(80);
  expect(Math.abs(Number(await lbImg.getAttribute("data-offset-y")))).toBeGreaterThanOrEqual(40);

  // Reset returns scale and pan offset to origin
  await page.keyboard.press("0");
  await expect(lbImg).toHaveAttribute("data-scale", "1");
  await expect(lbImg).toHaveAttribute("data-offset-x", "0");
  await expect(lbImg).toHaveAttribute("data-offset-y", "0");

  await lightbox.getByTestId("lightbox-dark-adapt-btn").click();
  await expect(lbImg).toHaveAttribute("data-dark-adapt", "original");
  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);
  await expect(svgImg).toHaveAttribute("data-dark-adapt", "original");

  // Right-click SVG -> context menu toggles it back to dark-adapted invert
  await svgImg.click({ button: "right" });
  const menu = page.getByTestId("context-menu");
  await expect(menu).toBeVisible();
  await menu.getByRole("button", { name: "暗色适配" }).click();
  await expect(svgImg).toHaveAttribute("data-dark-adapt", "invert");
});

test("Typora-style cascading context menu handles headings, tables, hr, insert submenu, and Ctrl+Wheel zoom", async ({
  page,
  workspace,
}) => {
  await workspace.writeFile(
    "README.md",
    [
      "## 寄存器总览",
      "",
      "| 偏移 | 名称 | 读写 |",
      "| --- | --- | --- |",
      "| +0x00 | GATE_MS | RW |",
      "| +0x04 | DETECT | RO |",
      "",
      "---",
      "",
      "普通正文段落。",
      "",
    ].join("\n")
  );
  await page.goto("/");
  await page.locator(".emde-tree-file", { hasText: "README.md" }).click();
  await expect(page.locator(".emde-tab.active")).toContainText("README.md");
  await expect(page.locator(".ProseMirror h2")).toContainText("寄存器总览");

  // 1. Right-click H2 without prior left click -> detects 二级标题 with active checkmark and converts to H3
  await page.locator(".ProseMirror h2").click({ button: "right" });
  const menu = page.getByTestId("context-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId("ctx-row-edit-strip")).toBeVisible();
  await expect(menu.getByTestId("ctx-row-format-inline")).toBeVisible();
  await expect(menu.getByTestId("ctx-row-format-block")).toBeVisible();
  const h2Trigger = menu.getByRole("button", { name: "二级标题" });
  await expect(h2Trigger).toBeVisible();
  await h2Trigger.hover();
  const blockSub = page.getByTestId("context-submenu-block-paragraph");
  await expect(blockSub).toBeVisible();
  await expect(blockSub.getByRole("button", { name: /^二级标题/ })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  await blockSub.getByRole("button", { name: /^三级标题/ }).click();
  await expect(page.locator(".ProseMirror h3")).toContainText("寄存器总览");

  // 2. Right-click directly on a table data cell -> dynamic 表格 submenu moves row & column + trimmed 插入 submenu
  await page.locator(".ProseMirror td", { hasText: "GATE_MS" }).click({ button: "right" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("button", { name: "引用" })).toBeDisabled();
  await menu.getByRole("button", { name: "表格" }).hover();
  const tableSub = page.getByTestId("context-submenu-block-table");
  await expect(tableSub).toBeVisible();
  await expect(tableSub.getByRole("button", { name: /^上移该行/ })).toBeDisabled();
  await tableSub.getByRole("button", { name: /^下移该行/ }).click();
  const row1Text = await page.locator(".ProseMirror tbody tr").nth(1).textContent();
  const row2Text = await page.locator(".ProseMirror tbody tr").nth(2).textContent();
  expect(row1Text).toContain("DETECT");
  expect(row2Text).toContain("GATE_MS");

  // Reopen inside table -> verify trimmed 插入 submenu (3 items only: 图像, 段落上方, 段落下方)
  await page.locator(".ProseMirror td", { hasText: "GATE_MS" }).click({ button: "right" });
  await menu.getByRole("button", { name: "插入" }).hover();
  const insSub = page.getByTestId("context-submenu-insert-menu");
  await expect(insSub).toBeVisible();
  await expect(insSub.getByRole("button")).toHaveCount(3);
  await expect(insSub).toContainText("图像");
  await expect(insSub).toContainText("段落（上方）");
  await expect(insSub).toContainText("段落（下方）");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  // 3. Right-click <hr> -> shows 水平分割线 submenu
  await page.locator(".ProseMirror hr").click({ button: "right" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("button", { name: "水平分割线" })).toBeVisible();
  await page.keyboard.press("Escape");

  // 4. Ctrl + Mouse Wheel zooms font size up/down cleanly and Ctrl+0 resets
  const docEl = page.locator(".ProseMirror");
  await docEl.hover();
  await page.evaluate(() => {
    const target = document.querySelector(".ProseMirror")!;
    target.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120 })
    );
  });
  await expect(page.getByTestId("statusbar")).toContainText("17px");
  await expect(page.locator("html")).toHaveCSS("--emde-doc-font-size", "17px");

  await page.evaluate(() => {
    const target = document.querySelector(".ProseMirror")!;
    target.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120 })
    );
  });
  await expect(page.getByTestId("statusbar")).toContainText("18px");

  await page.evaluate(() => {
    const target = document.querySelector(".ProseMirror")!;
    target.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: 120 })
    );
  });
  await expect(page.getByTestId("statusbar")).toContainText("17px");

  await page.keyboard.press("Control+0");
  await expect(page.getByTestId("statusbar")).not.toContainText("17px");
});

test("supports Typora-grade keyboard flows: instant ``` -> lang -> C code with auto-brackets, $$ math, --- hr, |a|b| table + Tab add-row, and selection wrap", async ({
  page,
  workspace,
}) => {
  await workspace.writeFile("docs/kb_ergonomics.md", "");
  await workspace.setSession([{ path: "docs/kb_ergonomics.md", ratio: 0 }], "docs/kb_ergonomics.md");
  await page.goto("/");

  const pm = page.locator(".ProseMirror");
  await expect(pm).toBeVisible();
  await pm.click();

  // 1. Instant ``` -> language picker focused (minimalist: no placeholder, no right-hand tags) -> `c` + Enter
  await page.keyboard.type("```");
  const langPicker = page.getByTestId("lang-picker");
  await expect(langPicker).toBeVisible();
  await expect(langPicker.locator("input")).toBeFocused();
  expect(await langPicker.locator("input").getAttribute("placeholder")).toBeNull();
  await expect(langPicker.locator(".emde-lang-option-tag")).toHaveCount(0);
  await expect(langPicker.locator(".emde-lang-option").first()).toHaveText("c");
  await page.keyboard.type("c");
  await page.keyboard.press("Enter");
  await expect(langPicker).toHaveCount(0);

  const cBlock = pm.locator('.emde-codeblock-wrapper[data-language="c"]');
  await expect(cBlock).toHaveCount(1);
  await page.keyboard.type("int main(void");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type(" {");
  await page.keyboard.press("Enter");
  await page.keyboard.type("return 0;");
  await expect(cBlock.locator(".cm-content")).toContainText("int main(void) {");
  await expect(cBlock.locator(".cm-content")).toContainText("return 0;");
  await expect(cBlock.locator(".cm-content")).toContainText("}");

  // Exit bottom code block cleanly with ArrowDown (moves to closing `}` line then auto-creates paragraph below)
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");

  // 2. $$ + Enter -> math block editor opens focused -> type formula -> Ctrl+Enter drops caret below
  await page.keyboard.type("$$");
  await page.keyboard.press("Enter");
  const mathPopover = page.getByTestId("math-editor-popover");
  await expect(mathPopover).toBeVisible();
  await expect(mathPopover.locator("textarea")).toBeFocused();
  await page.keyboard.type("E = mc^2");
  await page.keyboard.press("Control+Enter");
  await expect(mathPopover).toHaveCount(0);
  await expect(pm.locator(".emde-math-block .katex")).toBeVisible();

  // 3. --- + Enter -> horizontal rule + paragraph below
  await page.keyboard.type("---");
  await page.keyboard.press("Enter");
  await expect(pm.locator("hr")).toHaveCount(1);

  // 4. | 偏移 | 名称 | + Enter -> quick table + Tab on last cell auto-appends a new row
  await page.keyboard.type("| 偏移 | 名称 |");
  await page.keyboard.press("Enter");
  const tbl = pm.locator("table");
  await expect(tbl).toHaveCount(1);
  await expect(tbl.locator("tr")).toHaveCount(2);
  await page.keyboard.type("+0x00");
  await page.keyboard.press("Tab");
  await page.keyboard.type("CNT_GATE");
  await page.keyboard.press("Tab");
  await expect(tbl.locator("tr")).toHaveCount(3);
  await page.keyboard.type("+0x04");
  await expect(tbl.locator("tr").nth(2)).toContainText("+0x04");

  // 5. Select word with Ctrl+D and wrap with backtick -> inline code mark
  await page.keyboard.press("Control+d");
  await page.keyboard.type("`");
  await expect(tbl.locator("tr").nth(2).locator("code.emde-inline-code")).toContainText("0x04");
});

test("double-tap Ctrl toggles sticky Ctrl exploration mode for hover peek and click jump without holding Ctrl", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator(".emde-tree-file", { hasText: "code_semantics_demo.md" }).click();
  await expect(page.locator(".ProseMirror")).toBeVisible();

  const lockPill = page.getByTestId("status-ctrl-lock");
  await expect(lockPill).toHaveCount(0);

  // Double-tap Ctrl -> locks sticky Ctrl mode ON
  await page.keyboard.press("Control");
  await page.waitForTimeout(60);
  await page.keyboard.press("Control");
  await expect(lockPill).toBeVisible();
  await expect(lockPill).toContainText("Ctrl 锁定");
  await expect(page.locator("html")).toHaveClass(/emde-ctrl-pressed/);
  await expect(page.locator("html")).toHaveClass(/emde-ctrl-locked/);

  // Hover C symbol WITHOUT holding Ctrl -> quick peek card appears
  const fnTok = page.locator(".cm-line span", { hasText: /^UART_ComputeBrr$/ }).first();
  await fnTok.scrollIntoViewIfNeeded();
  await fnTok.hover();
  await expect(page.getByTestId("ctrl-hover-peek")).toBeVisible();

  // Plain left-click WITHOUT holding Ctrl -> jumps straight into Right Inspector Context Window
  await fnTok.click();
  await expect(page.getByTestId("context-window")).toContainText("firmware/Core/Src/uart.c");
  // Sticky mode remains active for subsequent exploration
  await expect(lockPill).toBeVisible();

  // Single tap Ctrl unlocks cleanly
  await page.keyboard.press("Control");
  await expect(lockPill).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveClass(/emde-ctrl-pressed/);
  await expect(page.locator("html")).not.toHaveClass(/emde-ctrl-locked/);
});

test("scales reading width elastically with font size, supports 3-tier standard/wide/full modes, and renders ClearType 400-weight KaTeX math matching body prose", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  await expect(page.locator(".ProseMirror")).toBeVisible();

  // Switch to Focus Write so full 1600px canvas is unobstructed
  await page.getByTestId("mode-write").click();
  const surface = page.locator(".emde-document-scroll .emde-pm-surface");

  const getWidth = () => surface.evaluate((el) => Math.round(el.getBoundingClientRect().width));

  // 1. Standard width at default 16px stays ~780px
  await expect(page.locator("html")).toHaveAttribute("data-reading-width", "standard");
  const std16 = await getWidth();
  expect(std16).toBeGreaterThanOrEqual(770);
  expect(std16).toBeLessThanOrEqual(790);

  // 2. Zooming font to 24px elastically widens standard column (~1152px) instead of squeezing text
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Control+=");
  }
  await expect(page.getByTestId("statusbar")).toContainText("24px");
  const std24 = await getWidth();
  expect(std24).toBeGreaterThanOrEqual(1120);
  expect(std24).toBeLessThanOrEqual(1180);

  // Reset to 16px
  await page.keyboard.press("Control+0");

  // 3. TopBar `...` menu -> 宽幅 & 铺满 segmented switcher + persistence + StatusBar cycle pill
  await page.getByTestId("topbar-more-btn").click();
  await page.getByTestId("reading-width-wide").click();
  await expect(page.locator("html")).toHaveAttribute("data-reading-width", "wide");
  await expect(page.getByTestId("status-reading-width")).toHaveText("宽幅");
  const wide16 = await getWidth();
  expect(wide16).toBeGreaterThanOrEqual(1000);
  expect(wide16).toBeLessThanOrEqual(1040);

  await page.getByTestId("reading-width-full").click();
  await expect(page.locator("html")).toHaveAttribute("data-reading-width", "full");
  await expect(page.getByTestId("status-reading-width")).toHaveText("铺满");
  const full16 = await getWidth();
  expect(full16).toBeGreaterThanOrEqual(1460);

  // Reload preserves `full` reading width via index.html cold-start script + localStorage
  await page.reload();
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-reading-width", "full");

  // Clicking StatusBar `铺满` pill cycles back cleanly to `standard`
  await page.getByTestId("status-reading-width").click();
  await expect(page.locator("html")).toHaveAttribute("data-reading-width", "standard");
  await expect(page.getByTestId("status-reading-width")).toHaveCount(0);

  // 4. Verify rendered KaTeX math matches body prose weight (400) & ink color with native ClearType
  const katexEl = page.locator(".emde-math-block .katex").first();
  await katexEl.scrollIntoViewIfNeeded();
  await expect(katexEl).toBeVisible();
  const mathStyle = await katexEl.evaluate((el) => {
    const cs = getComputedStyle(el);
    const p = el.closest(".ProseMirror")?.querySelector("p");
    const pCs = p ? getComputedStyle(p) : null;
    return {
      weight: cs.fontWeight,
      bodyWeight: pCs?.fontWeight ?? "400",
      color: cs.color,
      bodyColor: pCs?.color ?? cs.color,
      smoothing: cs.getPropertyValue("-webkit-font-smoothing").trim(),
    };
  });
  expect(mathStyle.weight).toBe(mathStyle.bodyWeight);
  expect(mathStyle.weight).toBe("400");
  expect(mathStyle.color).toBe(mathStyle.bodyColor);
  expect(mathStyle.smoothing).not.toBe("antialiased");
});

test("auto-activates Character Diagram Mode on ASCII/Unicode diagrams with 2:1 monospace, Fit-to-Width, and Fullscreen Lightbox zoom", async ({
  page,
  workspace,
}) => {
  await workspace.writeFile(
    "ascii_diagram.md",
    [
      "# 字符图测试",
      "",
      "```text",
      "╔══════════════════════════════════════════════════════════════════════════════╗",
      "║  Pure ASCII:  CNT_GATE_MS = 1000ms (0x0000_03E8)  clk = 100.00 MHz  [ALIGN]  ║",
      "║  纯中文行：系统上电后自动启动周期计数并锁存影子寄存器供主控读取无需额外停机  ║",
      "║  中英混排：• Ch0 (ADC1) ───▶ MCU 侧通过 AHB-Lite 访问 0x6001_0000 ◀─── FPGA  ║",
      "╚══════════════════════════════════════════════════════════════════════════════╝",
      "+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+",
      "| 31 | 30 | 29 | 28 | 27 | 26 | 25 | 24 | 23 | 22 | 21 | 20 | 19 | 18 | 17 | 16 | 15 | 14 | 13 | 12 | 11 | 10 |  9 |  8 |  7 |  6 |  5 |  4 |  3 |  2 |  1 |  0 |",
      "+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+",
      "│ 中文标签对齐校验                                                                                                                                              │",
      "└───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘",
      "  FLASH [████████████████████▓▓▓▓░░░░░░░░░░░░░░░░░░]  60.4%",
      "```",
      "",
      "```c",
      "uint32_t reg = 0x1234U;",
      "```",
      "",
    ].join("\n")
  );
  await page.goto("/");
  await page.locator(".emde-tree-file", { hasText: "ascii_diagram.md" }).click();
  await expect(page.locator(".emde-tab.active")).toContainText("ascii_diagram.md");

  const diagramBlock = page.locator(".emde-codeblock-wrapper").first();
  const cBlock = page.locator(".emde-codeblock-wrapper").nth(1);

  // 1. Diagram block automatically enables Character Diagram Mode; C block stays untouched
  await expect(diagramBlock).toHaveClass(/is-ascii-diagram/);
  await expect(cBlock).not.toHaveClass(/is-ascii-diagram/);
  await expect(diagramBlock.locator(".cm-gutters")).toBeHidden();
  await expect(cBlock.locator(".cm-gutters")).toBeVisible();

  // Verify `.cm-line` ITSELF (not just `.cm-editor`) inherits `--emde-font-diagram`, tight 1.18 line-height,
  // disabled ligatures, AND sub-pixel right-wall alignment across pure ASCII, pure CJK, and mixed CJK+arrow rows.
  const diagramMetrics = await diagramBlock.evaluate((wrapper) => {
    const lines = Array.from(wrapper.querySelectorAll(".cm-line"));
    const firstLine = lines[0];
    const cs = getComputedStyle(firstLine);
    const fontSize = parseFloat(cs.fontSize);
    const lineHeight = parseFloat(cs.lineHeight);
    const wallXs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const lineEl = lines[i];
      if (!lineEl) continue;
      const walker = document.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT);
      let lastText: Node | null = null;
      while (walker.nextNode()) lastText = walker.currentNode;
      if (!lastText) continue;
      const text = lastText.textContent ?? "";
      const lastIdx = text.length - 1;
      if (lastIdx < 0) continue;
      const range = document.createRange();
      range.setStart(lastText, lastIdx);
      range.setEnd(lastText, lastIdx + 1);
      wallXs.push(range.getBoundingClientRect().left);
    }
    const maxWallDrift = wallXs.length >= 5 ? Math.max(...wallXs) - Math.min(...wallXs) : 999;
    return {
      fontFamily: cs.fontFamily,
      ligatures: cs.fontVariantLigatures,
      letterSpacing: cs.letterSpacing,
      fontSize,
      lineHeightRatio: lineHeight / fontSize,
      wallCount: wallXs.length,
      maxWallDrift,
      cjkSpanCount: wrapper.querySelectorAll(".emde-dg-cjk").length,
      blkFullCount: wrapper.querySelectorAll(".emde-dg-blk-full").length,
      blkDarkCount: wrapper.querySelectorAll(".emde-dg-blk-dark").length,
      blkTrackCount: wrapper.querySelectorAll(".emde-dg-blk-track").length,
    };
  });
  expect(diagramMetrics.fontFamily).toContain("Maple Mono");
  expect(diagramMetrics.fontFamily).toContain("EMDE Diagram CJK");
  expect(diagramMetrics.ligatures).toBe("none");
  expect(["normal", "0px"]).toContain(diagramMetrics.letterSpacing);
  expect(diagramMetrics.lineHeightRatio).toBeLessThan(1.25);
  expect(diagramMetrics.wallCount).toBe(5);
  expect(diagramMetrics.maxWallDrift).toBeLessThan(0.5);
  expect(diagramMetrics.cjkSpanCount).toBeGreaterThanOrEqual(3);
  expect(diagramMetrics.blkFullCount).toBe(1);
  expect(diagramMetrics.blkDarkCount).toBe(1);
  expect(diagramMetrics.blkTrackCount).toBe(1);

  // 2. Fit-to-Width toggles cleanly and shrinks `.cm-line` font-size to fit wide 160-col diagram
  await diagramBlock.hover();
  const fitBtn = diagramBlock.getByTestId("codeblock-fit-btn");
  await expect(fitBtn).toBeVisible();
  await expect(diagramBlock.getByTestId("codeblock-wrap-btn")).toBeHidden();
  await fitBtn.click();
  await expect(diagramBlock).toHaveClass(/is-diagram-fit/);
  const fittedFontSize = await diagramBlock.locator(".cm-line").first().evaluate((el) =>
    parseFloat(getComputedStyle(el).fontSize)
  );
  expect(fittedFontSize).toBeLessThan(diagramMetrics.fontSize);

  // Toggle Fit-to-Width off restores original font size
  await fitBtn.click();
  await expect(diagramBlock).not.toHaveClass(/is-diagram-fit/);

  // 3. Fullscreen Lightbox opens native pan/zoom ASCII diagram viewer and closes cleanly on Escape
  const expandBtn = diagramBlock.getByTestId("codeblock-expand-btn");
  await expect(expandBtn).toBeVisible();
  await expandBtn.click();
  const lightbox = page.getByTestId("image-lightbox");
  await expect(lightbox).toBeVisible();
  const asciiPre = lightbox.getByTestId("lightbox-ascii-diagram");
  await expect(asciiPre).toBeVisible();
  await expect(asciiPre).toContainText("中文标签对齐校验");
  await expect(lightbox.getByTestId("lightbox-copy-ascii-btn")).toBeVisible();
  await lightbox.getByLabel("放大").click();
  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);
});

test("places smooth caret on next line after Shift+Enter and supports comma, float, scientific Ctrl+Hover & ^sup^/~sub~", async ({
  page,
  workspace,
}) => {
  await workspace.writeFile(
    "sci_and_caret.md",
    [
      "LineOneText",
      "",
      "频率 10,000 Hz，基准电压 10.00 V，时间常数 1.5e-3 s，载波 2.5×10^6^ Hz，水分子 H~2~O。",
      "",
    ].join("\n")
  );
  await page.goto("/");
  await page.locator(".emde-tree-file", { hasText: "sci_and_caret.md" }).click();
  await expect(page.locator(".emde-tab.active")).toContainText("sci_and_caret.md");

  // 1. Superscript & subscript Markdown rendered as real <sup> / <sub>
  await expect(page.locator(".ProseMirror sup", { hasText: "6" })).toBeVisible();
  await expect(page.locator(".ProseMirror sub", { hasText: "2" })).toBeVisible();

  // 2. Shift+Enter moves smooth caret immediately onto Line 2 (NOT top-left of Line 1!)
  const firstPara = page.locator(".ProseMirror p").first();
  const pBox = (await firstPara.boundingBox())!;
  await page.mouse.click(pBox.x + pBox.width - 8, pBox.y + pBox.height / 2);
  await page.keyboard.press("End");
  await page.waitForTimeout(80);
  const caret = page.getByTestId("smooth-caret");
  await expect(caret).toHaveClass(/is-visible/);
  const caretBefore = (await caret.boundingBox())!;

  await page.keyboard.press("Shift+Enter");
  await page.waitForTimeout(120);
  const caretAfterShiftEnter = (await caret.boundingBox())!;
  expect(caretAfterShiftEnter.y).toBeGreaterThan(caretBefore.y + 14);
  expect(caretAfterShiftEnter.x).toBeLessThan(caretBefore.x - 20);

  await page.keyboard.type("NextLine");
  await page.waitForTimeout(80);
  const caretAfterType = (await caret.boundingBox())!;
  expect(Math.abs(caretAfterType.y - caretAfterShiftEnter.y)).toBeLessThan(4);

  // 3. Ctrl+Hover on comma integer `10,000`, decimal `10.00`, E-notation `1.5e-3`, and `2.5×10<sup>6</sup>`
  const hoverProseToken = async (needle: string) => {
    const pt = await page.evaluate((target) => {
      const p = document.querySelectorAll(".ProseMirror p")[1];
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent || "";
        const idx = text.indexOf(target);
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(node, idx);
          r.setEnd(node, idx + target.length);
          const rect = r.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
      }
      return null;
    }, needle);
    expect(pt, `locate ${needle}`).not.toBeNull();
    await page.keyboard.down("Control");
    await page.mouse.move(pt!.x, pt!.y);
    const peek = page.getByTestId("ctrl-hover-peek");
    await expect(peek).toBeVisible();
    return peek;
  };

  const peek10k = await hoverProseToken("10,000");
  await expect(peek10k).toContainText("2710");
  await expect(peek10k).toContainText("10 k");
  await page.keyboard.up("Control");

  const peekFloat = await hoverProseToken("10.00");
  await expect(peekFloat).toContainText("f32 · IEEE 754");
  await expect(peekFloat).toContainText("41200000");
  await page.keyboard.up("Control");

  const peekSci = await hoverProseToken("1.5e-3");
  await expect(peekSci).toContainText("0.0015");
  await expect(peekSci).toContainText("1.5 m");
  await page.keyboard.up("Control");

  // Hover directly on `<sup>6</sup>` inside `2.5×10<sup>6</sup>` -> resolves 2,500,000 (`2.5 M`)!
  const supBox = (await page.locator(".ProseMirror sup", { hasText: "6" }).boundingBox())!;
  await page.keyboard.down("Control");
  await page.mouse.move(supBox.x + supBox.width / 2, supBox.y + supBox.height / 2);
  const peekSupSci = page.getByTestId("ctrl-hover-peek");
  await expect(peekSupSci).toBeVisible();
  await expect(peekSupSci).toContainText("2500000");
  await expect(peekSupSci).toContainText("2.5 M");
  await page.keyboard.up("Control");
});

test("exits trailing tables cleanly, relocates caret on Ctrl+Enter, and avoids spurious Verilog brace errors", async ({
  page,
  workspace,
}) => {
  await workspace.writeFile(
    "table_and_verilog.md",
    [
      "```verilog",
      "always @(*) begin",
      "    case (reg_addr)",
      "        14'h0002: mem_ahb_hrdata = {13'd0, running, cnt_ovf, data_valid, frame_seq};",
      "        default:  mem_ahb_hrdata = 32'd0;",
      "    endcase",
      "end",
      "```",
      "",
      "| 偏移 | 名称 | 说明 |",
      "| --- | --- | --- |",
      "| +0x00 | CNT_GATE | 闸门周期 |",
      "| +0x28 | 待扩展 | 尾行内容 |",
    ].join("\n")
  );
  await page.goto("/");
  await page.locator(".emde-tree-file", { hasText: "table_and_verilog.md" }).click();
  await expect(page.locator(".emde-tab.active")).toContainText("table_and_verilog.md");

  // 1. Verilog `{13'd0, ..., frame_seq}` must have zero unmatched red-wavy braces
  const verilogBlock = page.locator(".emde-codeblock-wrapper").first();
  await expect(verilogBlock).toContainText("frame_seq};");
  await expect(verilogBlock.locator(".emde-rb-unmatched")).toHaveCount(0);

  // 2. Ctrl+Enter in the last table cell appends a new row AND moves caret into the new row
  const lastCell = page.locator(".ProseMirror table tr").last().locator("td").last();
  await lastCell.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Control+Enter");
  await expect(page.locator(".ProseMirror table tr")).toHaveCount(4);
  await page.keyboard.type("+0x2C");
  await expect(page.locator(".ProseMirror table tr").nth(3).locator("td").first()).toContainText("+0x2C");

  // 3. Shift+Enter inserts an in-cell `<br>` without exiting the table
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("第二行");
  await expect(page.locator(".ProseMirror table tr").nth(3).locator("td").first().locator("br")).toHaveCount(1);

  // 4. ArrowDown on the last line of the last row of a trailing table exits cleanly to a new paragraph below
  await page.keyboard.press("ArrowDown");
  await page.keyboard.type("Exited via ArrowDown");
  await expect(page.locator(".ProseMirror > p").last()).toContainText("Exited via ArrowDown");

  // 5. Enter on the last row of a table moves cleanly into the existing paragraph below (no duplicate)
  await page.locator(".ProseMirror table tr").last().locator("td").last().click();
  await page.keyboard.press("Enter");
  await expect(page.locator(".ProseMirror > p")).toHaveCount(1);
});

test("Dual-theme images support GitHub fragments, auto suffix pairing, and light-only print from Dark mode", async ({
  page,
  workspace,
}) => {
  const lightSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><rect width="200" height="60" fill="#ffffff"/><text x="12" y="36" fill="#0f172a">LIGHT_VARIANT</text></svg>';
  const darkSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><rect width="200" height="60" fill="#141820"/><text x="12" y="36" fill="#f1f5f9">DARK_VARIANT</text></svg>';

  await workspace.writeFile("assets/block_light.svg", lightSvg);
  await workspace.writeFile("assets/block_dark.svg", darkSvg);
  await workspace.writeFile("assets/auto_arch.svg", lightSvg);
  await workspace.writeFile("assets/auto_arch_dark.svg", darkSvg);
  await workspace.writeFile("assets/badge_dark.svg", darkSvg);

  await workspace.writeFile(
    "docs/dual_theme_images.md",
    [
      "# 双主题图片验收",
      "",
      "![显式浅色图](../assets/block_light.svg#gh-light-mode-only)",
      "",
      "![显式深色图](../assets/block_dark.svg#gh-dark-mode-only)",
      "",
      "同行文字说明 ![深色徽章](../assets/badge_dark.svg#gh-dark-mode-only) 必须保留可见。",
      "",
      "![自动双主题框图](../assets/auto_arch.svg)",
      "",
    ].join("\n")
  );
  await workspace.setSession([{ path: "docs/dual_theme_images.md" }], "docs/dual_theme_images.md");
  await page.goto("/");
  await expect(page.locator(".emde-tab.active")).toContainText("dual_theme_images.md");

  const ghLight = page.locator('img.emde-inline-image[alt="显式浅色图"]');
  const ghDark = page.locator('img.emde-inline-image[alt="显式深色图"]');
  const inlineBadge = page.locator('img.emde-inline-image[alt="深色徽章"]');
  const inlineProseP = page.locator(".ProseMirror p", { hasText: "同行文字说明" });
  const autoArch = page.locator('img.emde-inline-image[alt="自动双主题框图"]');

  const switchTheme = async (theme: "light" | "sepia" | "dark") => {
    await page.getByTestId("topbar-more-btn").click();
    await page.locator(".emde-more-seg-btn").nth(["light", "sepia", "dark"].indexOf(theme)).click();
    await page.keyboard.press("Escape");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  };

  // 1. Light theme: gh-light visible, gh-dark & its standalone paragraph collapsed, inline prose preserved, auto_arch uses light file
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(ghLight).toBeVisible();
  await expect(ghDark).toBeHidden();
  await expect(page.locator('.ProseMirror p[data-theme-only-block="dark"]')).toHaveCSS("display", "none");
  await expect(inlineProseP).toBeVisible();
  await expect(inlineBadge).toBeHidden();
  await expect(autoArch).toBeVisible();
  await expect(autoArch).toHaveAttribute("src", /assets\/auto_arch\.svg$/);

  // 2. Dark theme: gh-dark visible with original (no invert), gh-light collapsed, auto_arch swaps to auto_arch_dark.svg un-inverted
  await switchTheme("dark");
  await expect(ghLight).toBeHidden();
  await expect(page.locator('.ProseMirror p[data-theme-only-block="light"]')).toHaveCSS("display", "none");
  await expect(ghDark).toBeVisible();
  await expect(ghDark).toHaveAttribute("data-dark-adapt", "original");
  await expect(ghDark).toHaveCSS("filter", "none");
  await expect(inlineBadge).toBeVisible();

  await expect(autoArch).toHaveAttribute("src", /assets\/auto_arch_dark\.svg$/);
  await expect(autoArch).toHaveAttribute("data-dark-adapt", "original");
  await expect(autoArch).toHaveAttribute("data-dark-native", "true");
  await expect(autoArch).toHaveCSS("filter", "none");

  // Double-clicking paired image in Dark opens Lightbox with dark native SVG and zero invert filter
  await autoArch.dblclick();
  const lightbox = page.getByTestId("image-lightbox");
  await expect(lightbox).toBeVisible();
  const lbImg = lightbox.locator("img");
  await expect(lbImg).toHaveAttribute("src", /assets\/auto_arch_dark\.svg$/);
  await expect(lbImg).toHaveAttribute("data-dark-adapt", "original");
  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);

  // 3. Sepia theme: behaves like Light paper (shows light variants)
  await switchTheme("sepia");
  await expect(ghLight).toBeVisible();
  await expect(ghDark).toBeHidden();
  await expect(autoArch).toHaveAttribute("src", /assets\/auto_arch\.svg$/);

  // 4. Printing from Dark theme forces light assets (both #gh-light-mode-only and suffix-paired auto_arch.svg)
  await switchTheme("dark");
  await expect(autoArch).toHaveAttribute("src", /assets\/auto_arch_dark\.svg$/);

  await page.emulateMedia({ media: "print" });
  await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
  await expect(ghLight).toBeVisible();
  await expect(ghDark).toBeHidden();
  await expect(autoArch).toHaveAttribute("src", /assets\/auto_arch\.svg$/);
  await expect(autoArch).toHaveCSS("filter", "none");

  // Restoring screen media + afterprint returns cleanly to Dark native assets
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  await page.emulateMedia({ media: "screen" });
  await expect(ghDark).toBeVisible();
  await expect(ghLight).toBeHidden();
  await expect(autoArch).toHaveAttribute("src", /assets\/auto_arch_dark\.svg$/);
});
