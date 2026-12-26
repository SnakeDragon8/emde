import { test, expect } from "./fixtures";

test.describe("EMDE Phase 1 MVP & QA Polish E2E", () => {
  test("zero console errors/warnings, quiet three-state layout, Windows Ctrl+K, and clickable Proofread jump", async ({
    page,
  }) => {

    await page.goto("/");
    await expect(page.getByTestId("topbar")).toBeVisible();
    await expect(page.getByTestId("prosemirror-editor")).toBeVisible();
    await expect(page.getByTestId("left-sidebar")).toBeVisible();
    await expect(page.getByTestId("open-command-palette")).toContainText("Ctrl+K");

    await expect(page.locator(".ProseMirror h1")).toContainText("STM32F4 UART DMA");
    await expect(page.locator(".emde-fm-bar")).toBeVisible();
    await expect(page.locator(".emde-src-anchor")).toContainText("uart.c");

    // Decoupled Desktop Spatial Layout:
    // - Left Sidebar holds BOTH File Tree + Live Outline simultaneously with draggable split handle
    // - Right Engineering Split stays closed by default for a spacious centered canvas, and clicking a C block causes ZERO shift!
    await expect(page.getByTestId("left-files-pane")).toBeVisible();
    await expect(page.getByTestId("left-outline-pane")).toBeVisible();
    await expect(page.getByTestId("left-split-resizer")).toBeVisible();
    await expect(page.getByTestId("right-inspector")).toHaveCount(0);
    const beforeX = (await page.locator(".ProseMirror h1").boundingBox())?.x;
    const cBlock = page.locator(".emde-codeblock-wrapper[data-language='c']").first();
    await cBlock.click();
    const afterX = (await page.locator(".ProseMirror h1").boundingBox())?.x;
    expect(afterX).toBe(beforeX);
    await expect(page.getByTestId("right-inspector")).toHaveCount(0);
    // Verify CodeMirror scroller uses JetBrains Mono (not browser fallback serif)
    const cmFont = await cBlock
      .locator(".cm-scroller")
      .evaluate((el) => getComputedStyle(el).fontFamily);
    expect(cmFont).toContain("JetBrains Mono");

    // Verify manual toggle opens wide (>= 420px) Right Engineering Split and closes cleanly
    await page.getByTestId("toggle-right-sidebar").click();
    const rightPane = page.getByTestId("right-inspector");
    await expect(rightPane).toBeVisible();
    const rightBox = await rightPane.boundingBox();
    expect(rightBox!.width).toBeGreaterThanOrEqual(420);
    await expect(rightPane).not.toContainText("8f3a1c2d");
    await page.getByTestId("toggle-right-sidebar").click();
    await expect(rightPane).toHaveCount(0);

    // Verify Math block double-click opens zero-reflow floating popover with live in-place KaTeX preview
    const mathBlock = page.locator(".emde-math-block").first();
    await mathBlock.dblclick();
    await expect(page.locator("textarea.emde-math-editor-block")).toBeFocused();
    await expect(mathBlock.locator(".katex")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("textarea.emde-math-editor-block")).toHaveCount(0);

    // Verify clicking empty header bar of Mermaid & C blocks NEVER expands the 4th HTML preview into code
    const mmdHeader = page
      .locator(".emde-codeblock-wrapper[data-language='mermaid'] .emde-block-toolbar")
      .first();
    await mmdHeader.scrollIntoViewIfNeeded();
    await mmdHeader.click();
    await expect(
      page.locator(".emde-codeblock-wrapper[data-language='html']").first().locator("iframe.emde-sandbox-iframe")
    ).toBeVisible();

    // Verify Left Sidebar Outline clicks on 3 -> 4 -> 5 highlight each item and smoothly advance scrollTop
    const leftOutline = page.locator("[data-testid='outline-list'] .emde-outline-item");
    await leftOutline.nth(3).click();
    await expect(leftOutline.nth(3)).toHaveClass(/active/);
    await leftOutline.nth(4).click();
    await expect(leftOutline.nth(4)).toHaveClass(/active/);
    await leftOutline.nth(5).click();
    await expect(leftOutline.nth(5)).toHaveClass(/active/);

    // Switch to Focus Write -> Right Inspector & Left Sidebar both hide cleanly
    await page.getByTestId("mode-write").click();
    await expect(page.getByTestId("right-inspector")).toHaveCount(0);
    await expect(page.getByTestId("left-sidebar")).toHaveCount(0);

    // Switch to Proofread on uart_design.md -> clean ("无异常"), then open proofread_cases.md -> 3 issues!
    await page.getByTestId("mode-proofread").click();
    await expect(page.getByTestId("left-sidebar")).toBeVisible();
    await expect(page.getByTestId("right-inspector")).toBeVisible();
    await expect(page.getByTestId("right-inspector")).toContainText("无异常");

    await page.locator(".emde-tree-file", { hasText: "proofread_cases.md" }).click();
    await expect(page.locator(".emde-issue-card")).toHaveCount(3);
    await page.locator(".emde-issue-card").first().click();

  });

  test("switches between WYSIWYG and Source mode with round-trip preservation", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByTestId("prosemirror-editor")).toBeVisible();

    await page.getByTestId("toggle-editor-mode").click();
    await expect(page.getByTestId("source-editor")).toBeVisible();
    const initialSource = await page.locator(".emde-source-editor .cm-content").innerText();
    const initialMetrics = await page.getByTestId("statusbar").innerText();
    expect(initialSource).toContain('emde:src="firmware/Core/Src/uart.c"');

    await page.getByTestId("toggle-editor-mode").click();
    await expect(page.getByTestId("prosemirror-editor")).toBeVisible();
    await page.getByTestId("toggle-editor-mode").click();
    await expect(page.getByTestId("source-editor")).toBeVisible();
    const afterRoundtrip = await page.locator(".emde-source-editor .cm-content").innerText();
    const afterMetrics = await page.getByTestId("statusbar").innerText();
    expect(afterMetrics).toBe(initialMetrics);
    expect(afterRoundtrip).toContain('emde:src="firmware/Core/Src/uart.c"');
    await page.locator(".emde-source-editor .cm-scroller").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(page.locator(".emde-source-editor .cm-content")).toContainText("921600 bps");
  });

  test("enforces HTML sandbox security, clean scroll passthrough, sidecar extraction + Ctrl+Z undo", async ({
    page,
  }) => {
    await page.goto("/");
    const htmlBlock = page.locator(".emde-codeblock-wrapper[data-language='html']").first();
    await htmlBlock.scrollIntoViewIfNeeded();
    await expect(htmlBlock).toBeVisible();

    const iframe = htmlBlock.locator("iframe.emde-sandbox-iframe");
    await expect(iframe).toBeVisible();
    expect(await iframe.getAttribute("sandbox")).toBe("allow-scripts");

    const wrap = htmlBlock.locator(".emde-scroll-passthrough");
    await expect(wrap).toHaveAttribute("data-sandbox-active", "false");
    await htmlBlock.locator(".emde-passthrough-shield").click();
    await expect(wrap).toHaveAttribute("data-sandbox-active", "true");
    await page.keyboard.press("Escape");
    await expect(wrap).toHaveAttribute("data-sandbox-active", "false");

    await htmlBlock.hover();
    await htmlBlock.getByRole("button", { name: "抽离" }).click();
    const diagramEmbed = page.locator(".emde-diagram-embed");
    await expect(diagramEmbed).toBeVisible();

    // Test persistent "还原内联" button restores inline HTML block directly
    await diagramEmbed.hover();
    await diagramEmbed.getByRole("button", { name: "还原内联" }).click();
    await expect(page.locator(".emde-codeblock-wrapper[data-language='html']").first()).toBeVisible();

    // Re-extract and also verify Ctrl+Z undo works
    const htmlBlockAgain = page.locator(".emde-codeblock-wrapper[data-language='html']").first();
    await htmlBlockAgain.hover();
    await htmlBlockAgain.getByRole("button", { name: "抽离" }).click();
    await expect(page.locator(".emde-diagram-embed")).toBeVisible();
    await page.locator(".ProseMirror h1").click();
    await page.keyboard.press("Control+z");
    await expect(page.locator(".emde-codeblock-wrapper[data-language='html']").first()).toBeVisible();
  });

  test("supports F8 multi-color highlighting with marks & inspector chip, right-click menu, and unified Ctrl+Z undo", async ({
    page,
  }) => {
    await page.goto("/");
    const cBlock = page.locator(".emde-codeblock-wrapper[data-language='c']").first();
    await cBlock.scrollIntoViewIfNeeded();

    // Unfocused code block must NOT highlight line 1 by default
    const initialActiveBg = await cBlock
      .locator(".cm-activeLine")
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(initialActiveBg).toBe("rgba(0, 0, 0, 0)");

    // Place caret directly on `baudrate` identifier and press F8
    const cmContent = cBlock.locator(".cm-content");
    await cmContent.click();
    const focusedActiveBg = await cBlock
      .locator(".cm-activeLine")
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(focusedActiveBg).not.toBe("rgba(0, 0, 0, 0)");
    await page.keyboard.press("Control+Home");
    // Move to line 4 (`    uint32_t baudrate;`) and press F8 on `uint32_t`
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("F8");

    await expect(cBlock.locator(".emde-f8-mark").first()).toBeVisible();
    await expect(page.locator(".emde-f8-chip").first()).toBeVisible();

    // Right-click opens EMDE context menu
    await cBlock.click({ button: "right" });
    await expect(page.getByTestId("context-menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("context-menu")).toHaveCount(0);

    // Unified Copy icon button morphs to green check in-place without popping a noisy toast or dark background
    const copyIconBtn = cBlock.getByRole("button", { name: "复制" });
    await copyIconBtn.click();
    await expect(copyIconBtn).toHaveClass(/copied/);
    const copiedBg = await copyIconBtn.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(copiedBg).toBe("rgba(0, 0, 0, 0)");
    await expect(page.getByTestId("toast-host")).toHaveCount(0);

    // Unified undo inside CodeMirror 6
    await cmContent.click();
    await page.keyboard.type("/*EDITED*/");
    await expect(cmContent).toContainText("/*EDITED*/");
    await page.keyboard.press("Control+z");
    await expect(cmContent).not.toContainText("/*EDITED*/");

    // Number hover card must NOT appear on plain hover, and MUST appear IMMEDIATELY on dblclick
    // WITHOUT moving the mouse out and back in!
    const numSpan = cBlock.locator(".cm-line span", { hasText: /^512$/ }).first();
    await numSpan.scrollIntoViewIfNeeded();
    const numBox = await numSpan.boundingBox();
    expect(numBox).not.toBeNull();
    await page.mouse.move(numBox!.x + numBox!.width / 2, numBox!.y + numBox!.height / 2);
    await page.waitForTimeout(260);
    await expect(page.locator(".emde-number-hover")).toHaveCount(0);

    // A1 Calm Selection: double-clicking `512` stays 100% quiet (ZERO auto-popup!)
    await numSpan.dblclick();
    await page.waitForTimeout(300);
    const numPopover = page.locator(".emde-number-hover");
    await expect(numPopover).toHaveCount(0);

    // Ctrl+Hover on `512` -> unified lightweight peek card with HEX/DEC/BIN (zero OCT)
    await page.mouse.move(numBox!.x + numBox!.width / 2, numBox!.y + numBox!.height / 2);
    await page.keyboard.down("Control");
    const numPeek = page.getByTestId("ctrl-hover-peek");
    await expect(numPeek).toBeVisible();
    await expect(numPeek.getByTestId("ctrl-peek-radices")).toBeVisible();
    await expect(numPeek).toContainText("0200");
    await expect(numPeek).toContainText("512");
    await expect(numPeek).toContainText("0000 0010 0000 0000");
    await expect(numPeek).not.toContainText("OCT");
    const peekKeys = await numPeek.locator(".emde-nh-key").allTextContents();
    expect(peekKeys).toEqual(["HEX", "DEC", "BIN"]);

    // Ctrl+Click `512` -> closes peek card and launches Interactive Floating Bit/Radix Calculator!
    await page.mouse.click(numBox!.x + numBox!.width / 2, numBox!.y + numBox!.height / 2);
    await page.keyboard.up("Control");
    await expect(numPeek).toHaveCount(0);
    await expect(numPopover).toBeVisible();
    await expect(numPopover).toContainText("0200");
    await expect(numPopover).not.toContainText("OCT");
    const numKeys = await numPopover.locator(".emde-nh-key").allTextContents();
    expect(numKeys.slice(0, 3)).toEqual(["HEX", "DEC", "BIN"]);
    // Verify NO faux-bold on HEX digits (real JetBrains Mono 500) and NO faded alternating BIN nibbles!
    const numStyle = await numPopover.evaluate((el) => {
      const hexDigits = el.querySelector(".emde-nh-digits");
      const nibs = Array.from(el.querySelectorAll(".emde-nh-nib"));
      return {
        hexWeight: hexDigits ? getComputedStyle(hexDigits).fontWeight : "",
        nibOpacities: nibs.map((n) => getComputedStyle(n).opacity),
      };
    });
    expect(numStyle.hexWeight).toBe("500");
    expect(numStyle.nibOpacities.every((o) => o === "1")).toBe(true);
    // Verify Interactive Bit Inspector: [3:0] labels, concise readout (NO redundant `(1)` or `(1 << 9)`), live bit-flip + reset!
    const bitInspector = numPopover.getByTestId("bit-inspector");
    await expect(bitInspector).toBeVisible();
    await expect(bitInspector).toContainText("[3:0]");
    await expect(numPopover.getByTestId("bit-readout")).toContainText("Bit 9");
    await bitInspector.locator('button[data-bit="9"]').hover();
    await expect(numPopover.getByTestId("bit-readout")).toHaveText("Bit 9 · 0x200");
    await bitInspector.locator('button[data-bit="0"]').click();
    await expect(numPopover).toContainText("0201");
    await expect(numPopover).toContainText("513");
    const resetBitBtn = numPopover.getByTestId("bit-reset-btn");
    await expect(resetBitBtn).toBeVisible();
    await resetBitBtn.click();
    await expect(numPopover).toContainText("0200");
    await expect(resetBitBtn).toBeHidden();

    const rawCopyBtn = numPopover.getByRole("button", { name: "复制" });
    const copyBox = await rawCopyBtn.boundingBox();
    expect(copyBox).not.toBeNull();
    // Copy button center aligns horizontally right above the mouse pointer X on `512`
    const pointerX = numBox!.x + numBox!.width / 2;
    const copyCenterX = copyBox!.x + copyBox!.width / 2;
    expect(Math.abs(copyCenterX - pointerX)).toBeLessThan(18);
    // Clicking Copy shows green check then smoothly auto-dismisses the unpinned calculator
    await rawCopyBtn.click();
    await expect(rawCopyBtn).toHaveClass(/copied/);
    await expect(numPopover).toHaveCount(0);

    // Right-clicking `512` opens standard context menu with `位域计算`, which opens the same interactive calculator!
    await numSpan.click({ button: "right" });
    await expect(page.getByTestId("context-menu")).toBeVisible();
    await expect(page.getByTestId("context-menu")).toContainText("位域计算");
    await expect(page.getByTestId("context-menu")).not.toContainText("在侧栏查看");
    await page.getByTestId("context-menu").getByRole("button", { name: /^位域计算/ }).click();
    await expect(numPopover).toBeVisible();
    // Pressing Escape dismisses an unpinned calculator cleanly
    await page.keyboard.press("Escape");
    await expect(numPopover).toHaveCount(0);

    // Ctrl+Click 32-bit hex literal `0x0000200C` -> preserves exact `0x0000200C` (NOT truncated `0x200C`) and 32-bit grid `[31:28]`!
    const hex32Span = cBlock.locator(".cm-line span", { hasText: /^0x0000200C$/ }).first();
    await hex32Span.scrollIntoViewIfNeeded();
    await hex32Span.click({ modifiers: ["Control"] });
    await expect(numPopover).toBeVisible();
    await expect(numPopover).toContainText("0000200C");
    await expect(numPopover).toContainText("32-bit");
    await expect(numPopover).toContainText("[31:28]");

    // Pin & per-tab isolation test:
    // Pin `0x0000200C`, flip bit 0 -> `0x0000200D`, switch to another tab -> pinned card HIDES (isolated to uart_design.md!),
    // switch BACK to uart_design.md -> pinned card REAPPEARS with flipped `0x0000200D` intact!
    await numPopover.getByTestId("popover-pin-btn").click();
    await expect(numPopover).toHaveClass(/is-pinned/);
    await numPopover.getByTestId("bit-inspector").locator('button[data-bit="0"]').click();
    await expect(numPopover).toContainText("0000200D");
    await page.locator(".emde-tree-file", { hasText: "protocol_and_tables.md" }).click();
    await expect(page.locator(".ProseMirror h1")).toContainText("协议帧");
    await expect(numPopover).toBeHidden();
    await page.locator(".emde-tab", { hasText: "uart_design.md" }).click();
    await expect(page.locator(".ProseMirror h1")).toContainText("STM32F4 UART DMA");
    await expect(numPopover).toBeVisible();
    await expect(numPopover).toContainText("0000200D");
    await numPopover.getByTestId("popover-pin-btn").click();
    await expect(numPopover).toHaveCount(0);

    // Unpinned out-of-viewport scroll rule: scrolling anchor out of view permanently dismisses calculator;
    // scrolling back into view does NOT re-appear it!
    await hex32Span.scrollIntoViewIfNeeded();
    await hex32Span.click({ modifiers: ["Control"] });
    await expect(numPopover).toBeVisible();
    await page.locator(".emde-document-scroll").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(numPopover).toHaveCount(0);
    await page.locator(".emde-document-scroll").evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.waitForTimeout(260);
    await expect(numPopover).toHaveCount(0);

    // Re-open `512` to verify right-click immediately dismisses calculator & opens standard context menu
    await page.locator(".ProseMirror h1").first().click();
    await numSpan.click({ modifiers: ["Control"] });
    await expect(numPopover).toBeVisible();

    // Right-clicking `512` MUST immediately dismiss calculator & open standard desktop context menu (never stacked!)
    await numSpan.click({ button: "right" });
    await expect(page.locator(".emde-number-hover")).toHaveCount(0);
    await expect(page.getByTestId("context-menu")).toBeVisible();
    await expect(page.getByTestId("context-menu").getByTestId("ctx-row-edit-strip")).toBeVisible();
    await expect(page.getByTestId("context-menu").getByRole("button", { name: "剪切" })).toBeVisible();
    await expect(page.getByTestId("context-menu").getByRole("button", { name: "粘贴" })).toBeVisible();
    await expect(page.getByTestId("context-menu").getByRole("button", { name: "全选" })).toBeVisible();
    await expect(page.getByTestId("context-menu")).toContainText("复制全部");
    await expect(page.getByTestId("context-menu")).toContainText("折叠");
    await expect(page.getByTestId("context-menu")).toContainText("位域计算");
    await expect(page.getByTestId("context-menu")).not.toContainText("在侧栏查看");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("context-menu")).toHaveCount(0);
    await page.waitForTimeout(260);
    await expect(page.locator(".emde-number-hover")).toHaveCount(0);

    // Clicking outside code block onto prose clears active-line highlight AND closes hover card
    await page.locator(".ProseMirror h1").first().click();
    await expect(page.locator(".emde-number-hover")).toHaveCount(0);
    await expect(cBlock.locator(".cm-activeLine").first()).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)"
    );

    // Math block: dblclick opens zero-reflow floating popover, text inside textarea is drag-selectable,
    // and editing + clicking outside commits & closes cleanly while keeping live KaTeX in place
    const mathBlock = page.locator(".emde-math-block").first();
    await mathBlock.scrollIntoViewIfNeeded();
    await mathBlock.dblclick();
    const mathInput = page.locator("textarea.emde-math-editor-block");
    await expect(mathInput).toBeVisible();
    const isDraggable = await mathBlock.evaluate((el) => (el as HTMLElement).draggable);
    expect(isDraggable).toBe(false);
    const mBox = await mathInput.boundingBox();
    expect(mBox).not.toBeNull();
    // Drag-select characters inside the math textarea
    await page.mouse.move(mBox!.x + 14, mBox!.y + 18);
    await page.mouse.down();
    await page.mouse.move(mBox!.x + 110, mBox!.y + 18, { steps: 4 });
    await page.mouse.up();
    const selLen = await mathInput.evaluate((el: HTMLTextAreaElement) => el.selectionEnd - el.selectionStart);
    expect(selLen).toBeGreaterThan(2);
    // Edit formula and click outside -> floating popover closes and updated formula renders in place
    await mathInput.fill("\\text{BaudRate} = \\frac{f_{\\text{PCLK2}}}{8 \\times \\text{USARTDIV}}");
    await page.locator(".ProseMirror h1").first().click();
    await expect(page.locator("textarea.emde-math-editor-block")).toHaveCount(0);
    await expect(mathBlock.locator(".katex")).toBeVisible();
  });

  test("supports Ctrl+F in-doc find, silent Typora-grade prose selection + keyboard/context formatting, and dirty-tab close undo recovery", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByTestId("prosemirror-editor")).toBeVisible();

    // 1. Ctrl+F find bar
    await page.keyboard.press("Control+f");
    await expect(page.getByTestId("find-bar")).toBeVisible();
    await page.locator(".emde-findbar input").fill("DMA");
    await expect(page.getByTestId("find-count")).toContainText("1/");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("find-bar")).toHaveCount(0);

    // 2. Typora-grade calm: Ctrl+Click on ordinary headings/paragraphs NEVER triggers legacy ProseMirror NodeSelection outline;
    //    mouse drag-selecting ordinary prose MUST stay 100% silent (ZERO floating action bubble!)
    const firstH1 = page.locator(".ProseMirror h1").first();
    await firstH1.click({ modifiers: ["Control"] });
    await expect(page.locator(".ProseMirror .ProseMirror-selectednode")).toHaveCount(0);

    const firstPara = page.locator(".ProseMirror p").first();
    await firstPara.scrollIntoViewIfNeeded();
    await firstPara.click({ modifiers: ["Control"] });
    await expect(page.locator(".ProseMirror .ProseMirror-selectednode")).toHaveCount(0);

    const pBox = await firstPara.boundingBox();
    expect(pBox).not.toBeNull();
    await page.mouse.move(pBox!.x + 12, pBox!.y + 14);
    await page.mouse.down();
    await page.mouse.move(pBox!.x + 140, pBox!.y + 14, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(340);
    await expect(page.getByTestId("selection-bubble")).toHaveCount(0);
    await expect(page.getByTestId("engineering-dashboard")).toHaveCount(0);

    // Keyboard shortcut Ctrl+B formats bold directly, and Right-click opens full ContextMenu (Strikethrough + Link)
    await page.keyboard.press("Control+b");
    await expect(firstPara.locator("strong").first()).toBeVisible();

    await page.mouse.click(pBox!.x + 60, pBox!.y + 14, { button: "right" });
    const ctxMenu = page.getByTestId("context-menu");
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.getByRole("button", { name: "添加链接" })).toBeVisible();
    await ctxMenu.getByRole("button", { name: /^格式/ }).hover();
    const fmtSub = page.getByTestId("context-submenu-format-more");
    await expect(fmtSub).toBeVisible();
    await fmtSub.getByRole("button", { name: /^删除线/ }).click();
    await expect(firstPara.locator("del")).toBeVisible();

    await page.mouse.click(pBox!.x + 60, pBox!.y + 14, { button: "right" });
    await expect(ctxMenu).toBeVisible();
    await ctxMenu.getByRole("button", { name: "添加链接" }).click();
    const linkPop = page.getByTestId("link-popover");
    await expect(linkPop).toBeVisible();
    await linkPop.locator("input").fill("https://www.st.com");
    await linkPop.locator("input").press("Enter");
    await expect(linkPop).toHaveCount(0);
    await expect(firstPara.locator("a[href='https://www.st.com']")).toBeVisible();

    // 3. With auto-save disabled via TopBar menu: close dirty tab -> non-modal toast offers "[恢复]"
    await page.getByTestId("topbar-more-btn").click();
    await page.getByTestId("menu-toggle-autosave").click();
    await page.keyboard.press("Escape");
    await page.locator(".emde-tab.active .emde-tab-close").click();
    await expect(page.getByTestId("toast-host")).toContainText("未保存");
    await page.getByTestId("toast-host").getByRole("button", { name: "恢复" }).click();
    await expect(page.locator(".emde-tab.active")).toContainText("uart_design.md");

    // 4. Re-enable auto-save -> closing dirty tab auto-saves cleanly and Ctrl+Shift+T reopens it
    await page.getByTestId("topbar-more-btn").click();
    await page.getByTestId("menu-toggle-autosave").click();
    await page.keyboard.press("Escape");
    await page.locator(".emde-tab.active .emde-tab-close").click();
    await expect(page.locator(".emde-tab")).toHaveCount(0);
    await page.keyboard.press("Control+Shift+T");
    await expect(page.locator(".emde-tab.active")).toContainText("uart_design.md");
  });

  test("supports IME protection, 3 themes, reading font presets, Ctrl+=/0 zoom, and 5,000 line benchmark", async ({
    page,
  }) => {
    await page.goto("/");

    const firstPara = page.locator(".ProseMirror p").first();
    await firstPara.click();
    await page.evaluate(() => {
      const pm = document.querySelector(".ProseMirror");
      pm?.dispatchEvent(new CompositionEvent("compositionstart", { data: "测试" }));
      pm?.dispatchEvent(new CompositionEvent("compositionend", { data: "中文输入正常" }));
    });
    await page.keyboard.type("中文输入正常");
    await expect(firstPara).toContainText("中文输入正常");

    await page.keyboard.press("Control+k");
    await page.locator(".emde-palette-input-row input").fill("暗色岩黑");
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    await page.keyboard.press("Control+k");
    await page.locator(".emde-palette-input-row input").fill("暖纸护眼");
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "sepia");

    await page.keyboard.press("Control+k");
    await page.locator(".emde-palette-input-row input").fill("书卷衬线");
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-font-preset", "serif");

    await page.keyboard.press("Control+=");
    await expect(page.getByTestId("statusbar")).toContainText("17px");
    await page.keyboard.press("Control+0");
    await expect(page.getByTestId("statusbar")).not.toContainText("17px");

    await page.keyboard.press("Control+k");
    await page.locator(".emde-palette-input-row input").fill("5,000");
    const t0 = Date.now();
    await page.keyboard.press("Enter");
    await expect(page.locator(".ProseMirror h1")).toContainText("5,000 行外设驱动基准文档");
    const elapsedMs = Date.now() - t0;
    expect(await page.locator(".emde-codeblock-wrapper[data-language='c']").count()).toBe(50);
    expect(elapsedMs).toBeLessThan(8000);
    await page.getByTestId("toggle-editor-mode").click();
    await expect(page.locator(".emde-print-source")).toContainText("periph_50_step_77");
    expect((await page.locator(".emde-print-source").textContent())!.split("\n").length).toBeGreaterThanOrEqual(5000);
    await page.reload();
    await expect(page.locator(".ProseMirror h1")).toContainText("5,000");
    await expect(page.locator(".emde-codeblock-wrapper[data-language='c']")).toHaveCount(50);
  });

  test("supports slash block menu, Ctrl+H find & replace, codeblock lang picker + collapse, and sidebar file tree management", async ({
    page,
  }) => {

    await page.goto("/");
    await expect(page.getByTestId("prosemirror-editor")).toBeVisible();

    // 1. CodeBlock language picker dropdown & collapse/expand toggle
    const cBlock = page.locator(".emde-codeblock-wrapper[data-language='c']").first();
    await cBlock.scrollIntoViewIfNeeded();
    await cBlock.locator(".emde-tb-lang").click();
    await expect(page.getByTestId("lang-picker")).toBeVisible();
    await page.getByTestId("lang-picker").locator(".emde-lang-option", { hasText: /^cpp$/ }).click();
    await expect(page.getByTestId("lang-picker")).toHaveCount(0);
    const cppBlock = page.locator(".emde-codeblock-wrapper[data-language='cpp']").first();
    await expect(cppBlock).toBeVisible();

    await cppBlock.getByRole("button", { name: "折叠代码块" }).click();
    await expect(cppBlock).toHaveClass(/is-collapsed/);
    await expect(cppBlock.locator(".emde-code-collapsed-bar")).toBeVisible();
    await cppBlock.locator(".emde-code-collapsed-bar").click();
    await expect(cppBlock).not.toHaveClass(/is-collapsed/);
    await expect(cppBlock.locator(".emde-code-collapsed-bar")).toBeHidden();

    // 1a. Main-editor CodeBlock word-wrap toggle (matches RightInspector Context Window wrap toggle)
    await cppBlock.hover();
    const wrapBtn = cppBlock.getByTestId("codeblock-wrap-btn");
    await expect(wrapBtn).toBeVisible();
    await expect(cppBlock).not.toHaveClass(/is-wrapped/);
    await wrapBtn.click();
    await expect(wrapBtn).toHaveClass(/active/);
    await expect(cppBlock).toHaveClass(/is-wrapped/);
    await expect(cppBlock.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
    await wrapBtn.click();
    await expect(wrapBtn).not.toHaveClass(/active/);
    await expect(cppBlock).not.toHaveClass(/is-wrapped/);

    // 1b. Mermaid `源码 <-> 预览` zero-flicker cached transition + smooth collapse/unfold
    const mmdBlock = page.locator(".emde-codeblock-wrapper[data-language='mermaid']").first();
    await mmdBlock.scrollIntoViewIfNeeded();
    await expect(mmdBlock.locator(".emde-mermaid-box svg")).toBeVisible();
    await expect(mmdBlock.getByTestId("codeblock-wrap-btn")).toBeHidden();
    await mmdBlock.getByRole("button", { name: "源码" }).click();
    await expect(mmdBlock.locator(".emde-cm-host")).toBeVisible();
    await expect(mmdBlock.getByTestId("codeblock-wrap-btn")).toBeVisible();
    // Returning to preview uses the synchronous SVG cache -> SVG is immediately mounted with zero blank flash!
    await mmdBlock.getByRole("button", { name: "预览" }).click();
    const immediateSvgCount = await mmdBlock.locator(".emde-mermaid-box svg").count();
    expect(immediateSvgCount).toBe(1);
    await expect(mmdBlock.locator(".emde-mermaid-box svg")).toBeVisible();

    // 1c. Mermaid fullscreen Lightbox expansion via header expand button (`⤢`)
    const mmdExpandBtn = mmdBlock.getByTestId("codeblock-expand-btn");
    await expect(mmdExpandBtn).toBeVisible();
    await mmdExpandBtn.click();
    await expect(page.getByTestId("image-lightbox")).toBeVisible();
    await expect(page.getByTestId("lightbox-svg-diagram").locator("svg")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("image-lightbox")).toHaveCount(0);

    // 2. Slash command block insertion menu (`/table` -> Enter inserts a table)
    const initialTables = await page.locator(".ProseMirror table").count();
    const firstPara = page.locator(".ProseMirror p").first();
    await firstPara.scrollIntoViewIfNeeded();
    await firstPara.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/table");
    await expect(page.getByTestId("slash-menu")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("slash-menu")).toHaveCount(0);
    await expect(page.locator(".ProseMirror table")).toHaveCount(initialTables + 1);

    // 3. Ctrl+H Find & Replace in WYSIWYG
    await page.keyboard.press("Control+h");
    await expect(page.getByTestId("find-bar")).toBeVisible();
    await expect(page.getByTestId("replace-row")).toBeVisible();
    await page.locator(".emde-findbar input").first().fill("DMA");
    await expect(page.getByTestId("find-count")).toContainText("1/");
    await page.getByTestId("replace-row").locator("input").fill("DMA_EX");
    await page.getByTestId("replace-row").getByRole("button", { name: "替换当前" }).click();
    await expect(page.locator(".ProseMirror")).toContainText("DMA_EX");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("find-bar")).toHaveCount(0);

    // 4. Sidebar file management: create folder -> verify in tree -> right-click delete
    await page.getByRole("button", { name: "新建文件夹" }).click();
    const treeInput = page.locator(".emde-new-file-form input");
    await expect(treeInput).toBeVisible();
    await treeInput.fill("docs/hw_notes");
    await treeInput.press("Enter");
    const newDir = page.locator(".emde-tree-dir", { hasText: "hw_notes" });
    await expect(newDir).toBeVisible();
    await newDir.click({ button: "right" });
    await expect(page.getByTestId("context-menu")).toBeVisible();
    await page.getByTestId("context-menu").getByRole("button", { name: "删除" }).click();
    await expect(page.locator(".emde-tree-dir", { hasText: "hw_notes" })).toHaveCount(0);

  });

  test("enforces unified 2-stage chip selection, Math copy buttons, Class-A inline code + prose numeric dashboard, and zero pure-action popover clutter", async ({
    page,
  }) => {

    await page.goto("/");
    await expect(page.getByTestId("prosemirror-editor")).toBeVisible();

    // 1. Inline math: single-click -> blue ring ONLY (ZERO floating action bar!) -> Ctrl+C -> blue fill!
    const inlineMath = page.locator(".emde-math-inline").first();
    await inlineMath.scrollIntoViewIfNeeded();
    await inlineMath.click();
    await expect(inlineMath).toHaveClass(/emde-chip-selected/);
    await expect(inlineMath).not.toHaveClass(/emde-chip-copied/);
    await page.mouse.move(10, 10);
    await page.waitForTimeout(300);
    await expect(page.getByTestId("chip-quick-bar")).toHaveCount(0);
    const mathRingBg = await inlineMath.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(mathRingBg).toBe("rgba(0, 0, 0, 0)");
    await expect(page.locator(".emde-pm-sel-rect:visible")).toHaveCount(0);

    await page.keyboard.press("Control+c");
    await expect(inlineMath).toHaveClass(/emde-chip-copied/);
    await expect(inlineMath).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

    // Double-clicking inline math opens zero-reflow floating popover WITH top-right Copy button!
    const secondInlineMath = page.locator(".emde-math-inline").nth(1);
    const secondBoxBefore = await secondInlineMath.boundingBox();
    expect(secondBoxBefore).not.toBeNull();
    const imBox = await inlineMath.boundingBox();
    expect(imBox).not.toBeNull();
    await page.mouse.dblclick(imBox!.x + imBox!.width / 2, imBox!.y + imBox!.height / 2);
    const inlineMathInput = page.locator("input.emde-math-editor-inline");
    await expect(inlineMathInput).toBeFocused();
    const inlineEditCopy = page.getByTestId("math-editor-copy-btn");
    await expect(inlineEditCopy).toBeVisible();
    await inlineEditCopy.click();
    await expect(inlineEditCopy).toHaveClass(/copied/);
    await expect(inlineMathInput).toBeFocused();
    // Zero-reflow guarantee: 2nd formula in the same paragraph MUST NOT shift vertically onto another line!
    const secondBoxDuring = await secondInlineMath.boundingBox();
    expect(Math.abs(secondBoxDuring!.y - secondBoxBefore!.y)).toBeLessThan(2);
    // Clicking directly on the 2nd formula closes 1st popover and selects 2nd formula on try #1!
    await secondInlineMath.click();
    await expect(inlineMathInput).toHaveCount(0);
    await expect(secondInlineMath).toHaveClass(/emde-chip-selected/);

    // 2. Block math: matches CodeBlock with a quiet top-right hover Copy button (ZERO floating quick bar!)
    const blockMath = page.locator(".emde-math-block").first();
    await blockMath.scrollIntoViewIfNeeded();
    await blockMath.click();
    await expect(blockMath).toHaveClass(/emde-chip-selected/);
    await expect(blockMath).not.toHaveClass(/emde-chip-copied/);
    await page.waitForTimeout(300);
    await expect(page.getByTestId("chip-quick-bar")).toHaveCount(0);
    const blockRingBg = await blockMath.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(blockRingBg).toBe("rgba(0, 0, 0, 0)");

    // Clicking top-right Copy button -> unified Stage 2 (BOTH green checkmark AND calm blue fill!)
    await blockMath.hover();
    const bmCopyBtn = blockMath.getByTestId("math-block-copy-btn");
    await expect(bmCopyBtn).toBeVisible();
    await bmCopyBtn.click();
    await expect(bmCopyBtn).toHaveClass(/copied/);
    await expect(blockMath).toHaveClass(/emde-chip-copied/);
    await expect(blockMath).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

    // Re-select back to Stage 1, then Ctrl+C -> identical unified feedback (BOTH blue fill AND green checkmark!)
    await page.locator(".ProseMirror h1").first().click();
    await blockMath.click();
    await expect(blockMath).toHaveClass(/emde-chip-selected/);
    await expect(blockMath).not.toHaveClass(/emde-chip-copied/);
    await expect(bmCopyBtn).not.toHaveClass(/copied/);
    await page.keyboard.press("Control+c");
    await expect(blockMath).toHaveClass(/emde-chip-copied/);
    await expect(blockMath).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(bmCopyBtn).toHaveClass(/copied/);

    // Re-select back to Stage 1, then Right-click Copy -> identical unified feedback (BOTH blue fill AND green checkmark!)
    await page.locator(".ProseMirror h1").first().click();
    await blockMath.click();
    await expect(blockMath).not.toHaveClass(/emde-chip-copied/);
    await expect(bmCopyBtn).not.toHaveClass(/copied/);
    await blockMath.click({ button: "right" });
    await page.getByTestId("context-menu").getByRole("button", { name: /^复制/ }).click();
    await expect(blockMath).toHaveClass(/emde-chip-copied/);
    await expect(bmCopyBtn).toHaveClass(/copied/);

    // Double-click block math -> smooth caret locks pixel-exact on line 1 from frame 0,
    // top-right Copy button exists in editor popover, and interior stays cleanly un-tinted!
    await blockMath.dblclick();
    const bmTextarea = page.locator("textarea.emde-math-editor-block");
    await expect(bmTextarea).toBeFocused();
    await expect(page.getByTestId("math-editor-copy-btn")).toBeVisible();
    await expect(blockMath).toHaveClass(/is-editing/);
    await expect(blockMath).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const taRect = await bmTextarea.boundingBox();
    const caretInit = await page.getByTestId("smooth-caret").boundingBox();
    await page.waitForTimeout(160);
    const caretSettled = await page.getByTestId("smooth-caret").boundingBox();
    expect(taRect).not.toBeNull();
    expect(caretInit).not.toBeNull();
    expect(caretSettled).not.toBeNull();
    expect(caretInit!.y).toBeGreaterThanOrEqual(taRect!.y);
    expect(caretInit!.y - taRect!.y).toBeLessThan(42);
    expect(Math.abs(caretSettled!.y - caretInit!.y)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(caretSettled!.x - caretInit!.x)).toBeLessThanOrEqual(1.5);
    await page.keyboard.press("Escape");
    await expect(bmTextarea).toHaveCount(0);

    // 3. Inline code (`BRR = 0x02D9`) belongs strictly to Class-A text flow:
    //    Single-click places a visible smooth caret immediately for direct editing;
    //    double-clicking numeric literal `0x02D9` inside inline code surfaces the shared Engineering Dashboard!
    const inlineCode = page.locator("code.emde-inline-code", { hasText: "BRR" }).first();
    await inlineCode.scrollIntoViewIfNeeded();
    await inlineCode.click();
    await expect(page.locator(".emde-chip-selected")).toHaveCount(0);
    await expect(page.getByTestId("smooth-caret")).toHaveClass(/is-visible/);
    await page.keyboard.type("X");
    await expect(inlineCode).toContainText("X");
    await page.keyboard.press("Control+z");
    await expect(inlineCode).not.toContainText("X");

    const hexCoordsInInlineCode = await inlineCode.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const txt = node.textContent || "";
        const idx = txt.indexOf("0x02D9");
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(node, idx);
          r.setEnd(node, idx + "0x02D9".length);
          const rect = r.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
      }
      return null;
    });
    expect(hexCoordsInInlineCode).not.toBeNull();
    // A1 Calm Selection inside inline code: double-click selects cleanly with ZERO auto-popup!
    await page.mouse.dblclick(hexCoordsInInlineCode!.x, hexCoordsInInlineCode!.y);
    await page.waitForTimeout(280);
    const proseDashboard = page.getByTestId("engineering-dashboard");
    await expect(proseDashboard).toHaveCount(0);
    // Ctrl+Hover on `0x02D9` inside inline code -> shows unified HEX/DEC/BIN peek; Ctrl+Click opens Interactive Bit Calculator!
    await page.mouse.move(hexCoordsInInlineCode!.x, hexCoordsInInlineCode!.y);
    await page.keyboard.down("Control");
    const inlineNumPeek = page.getByTestId("ctrl-hover-peek");
    await expect(inlineNumPeek).toBeVisible();
    await expect(inlineNumPeek).toContainText("02D9");
    await expect(inlineNumPeek).toContainText("729");
    await page.mouse.click(hexCoordsInInlineCode!.x, hexCoordsInInlineCode!.y);
    await expect(proseDashboard).toBeVisible();
    await page.mouse.move(hexCoordsInInlineCode!.x + 2, hexCoordsInInlineCode!.y);
    await page.waitForTimeout(310);
    await expect(inlineNumPeek).toHaveCount(0);
    await page.keyboard.up("Control");
    await expect(inlineNumPeek).toHaveCount(0);
    await expect(proseDashboard).toBeVisible();
    await expect(proseDashboard).toContainText("02D9");
    await expect(proseDashboard).toContainText("729");
    await page.keyboard.press("Escape");
    await expect(proseDashboard).toHaveCount(0);

    // 4. Figure 3 regression: multi-token range selection + hover over inline math must NEVER punch an opaque hole!
    const brrPara = page.locator(".ProseMirror p", { hasText: "APB2" }).first();
    await brrPara.scrollIntoViewIfNeeded();
    const pBox = await brrPara.boundingBox();
    expect(pBox).not.toBeNull();
    await page.mouse.click(pBox!.x + 24, pBox!.y + 12, { clickCount: 3 });
    await page.waitForTimeout(120);
    const mBox = await inlineMath.boundingBox();
    expect(mBox).not.toBeNull();
    await page.mouse.move(mBox!.x + mBox!.width / 2, mBox!.y + mBox!.height / 2);
    await page.waitForTimeout(100);
    await expect(inlineMath).toHaveClass(/is-range-selected/);
    const hoveredInSelBg = await inlineMath.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(hoveredInSelBg).toBe("rgba(0, 0, 0, 0)");

    // 5. Frontmatter follows exact same Class-B Object rule: single-click -> blue ring, Ctrl+C -> blue fill, dblclick -> full-width YAML card!
    const fmBar = page.locator(".emde-fm-bar").first();
    await fmBar.scrollIntoViewIfNeeded();
    await fmBar.click();
    await expect(fmBar).toHaveClass(/emde-chip-selected/);
    await expect(fmBar.locator("textarea")).toHaveCount(0);
    await page.keyboard.press("Control+c");
    await expect(fmBar).toHaveClass(/emde-chip-copied/);
    await fmBar.dblclick();
    await expect(fmBar.locator("textarea")).toBeFocused();
    const fmEditorBox = await fmBar.locator(".emde-fm-editor").boundingBox();
    expect(fmEditorBox).not.toBeNull();
    expect(fmEditorBox!.width).toBeGreaterThan(420);
    // Item 1 & 2: YAML textarea MUST display a visible smooth caret inside its bounds,
    // and tri-state input colors (EN Blue / ZH Red / CAPS Green) + Insert Overtype block MUST work!
    const smoothCaret = page.getByTestId("smooth-caret");
    await expect(smoothCaret).toHaveClass(/is-visible/);
    const caretBoxYaml = await smoothCaret.boundingBox();
    expect(caretBoxYaml).not.toBeNull();
    expect(caretBoxYaml!.x).toBeGreaterThanOrEqual(fmEditorBox!.x);
    expect(caretBoxYaml!.x).toBeLessThanOrEqual(fmEditorBox!.x + fmEditorBox!.width);

    await expect(smoothCaret).toHaveCSS("background-color", "rgb(37, 99, 235)");
    await page.evaluate(() => {
      const api = (window as unknown as { __EMDE_CARET__?: { setInputState: (s: string) => void } }).__EMDE_CARET__;
      api?.setInputState("zh");
    });
    await expect(page.locator("html")).toHaveAttribute("data-input-state", "zh");
    await expect(page.getByTestId("status-caret-pill")).toContainText("中");
    await expect(smoothCaret).toHaveCSS("background-color", "rgb(225, 29, 72)");

    await page.evaluate(() => {
      const api = (window as unknown as { __EMDE_CARET__?: { setInputState: (s: string) => void } }).__EMDE_CARET__;
      api?.setInputState("caps");
    });
    await expect(page.locator("html")).toHaveAttribute("data-input-state", "caps");
    await expect(page.getByTestId("status-caret-pill")).toContainText("CAPS");
    await expect(smoothCaret).toHaveCSS("background-color", "rgb(5, 150, 105)");

    // Insert key toggles Overtype block cursor (小方块) sharing the active color
    await page.keyboard.press("Insert");
    await expect(page.locator("html")).toHaveAttribute("data-caret-mode", "overtype");
    await expect(page.getByTestId("status-caret-pill")).toContainText("OVR");
    await expect
      .poll(async () => (await smoothCaret.boundingBox())?.width ?? 0)
      .toBeGreaterThanOrEqual(7.5);
    await page.keyboard.press("Insert");
    await expect(page.locator("html")).toHaveAttribute("data-caret-mode", "insert");
    await page.evaluate(() => {
      const api = (window as unknown as { __EMDE_CARET__?: { setInputState: (s: string) => void } }).__EMDE_CARET__;
      api?.setInputState("en");
    });

    await page.keyboard.press("Escape");
    await expect(fmBar.locator("textarea")).toHaveCount(0);

    // 5b. Source anchor (`uart.c › L1-17`): single-click selects cleanly (no floating bar), double-click opens Context Window!
    const srcAnchor = page.locator(".emde-src-anchor").first();
    await srcAnchor.scrollIntoViewIfNeeded();
    await srcAnchor.click();
    await expect(srcAnchor).toHaveClass(/emde-chip-selected/);
    await expect(page.getByTestId("chip-quick-bar")).toHaveCount(0);
    await srcAnchor.dblclick();
    await expect(page.getByTestId("context-window")).toBeVisible();
    await expect(page.getByTestId("context-window")).toContainText("uart.c");

    // 6. CodeBlock ordinary identifier (`baudrate`): double-clicking stays 100% silent (ZERO pure-action popover!),
    //    while F8 keyboard shortcut highlights it and right-clicking the sidebar F8 chip cancels it cleanly!
    const cBlock = page.locator(".emde-codeblock-wrapper[data-language='c']").first();
    await cBlock.scrollIntoViewIfNeeded();
    const identSpan = cBlock.locator(".cm-line span", { hasText: /^baudrate$/ }).first();
    await identSpan.scrollIntoViewIfNeeded();
    await identSpan.dblclick();
    await page.waitForTimeout(320);
    await expect(page.getByTestId("engineering-dashboard")).toHaveCount(0);
    await expect(page.getByTestId("code-quick-bar")).toHaveCount(0);
    await page.keyboard.press("F8");
    const inspectorChip = page.locator(".emde-f8-chip", { hasText: "baudrate" });
    await expect(inspectorChip).toBeVisible();
    await inspectorChip.click({ button: "right" });
    await expect(inspectorChip).toHaveCount(0);

    // 7. Source mode: ZERO pure-action floating bar, unified ContextMenu (zero native menu), ZERO ghost ProseMirror caret!
    await page.locator(".ProseMirror p").first().click();
    await expect(page.getByTestId("smooth-caret")).toHaveClass(/is-visible/);
    await page.getByTestId("toggle-editor-mode").click();
    await expect(page.getByTestId("source-editor")).toBeVisible();
    await expect(page.getByTestId("smooth-caret")).not.toHaveClass(/is-visible/);
    await expect(page.getByTestId("smooth-caret")).toHaveCSS("opacity", "0");
    const srcContent = page.locator(".emde-source-editor .cm-content");
    await srcContent.click();
    await expect(page.getByTestId("smooth-caret")).not.toHaveClass(/is-visible/);
    await expect(page.getByTestId("smooth-caret")).toHaveCSS("opacity", "0");
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Shift+End");
    await page.waitForTimeout(300);
    await expect(page.getByTestId("source-quick-bar")).toHaveCount(0);
    await srcContent.click({ button: "right", position: { x: 60, y: 36 } });
    await expect(page.getByTestId("context-menu")).toBeVisible();
    await expect(page.getByTestId("context-menu").getByTestId("ctx-row-edit-strip")).toBeVisible();
    await expect(page.getByTestId("context-menu").getByRole("button", { name: "剪切" })).toBeVisible();
    await expect(page.getByTestId("context-menu").getByRole("button", { name: "复制" })).toBeVisible();
    await expect(page.getByTestId("context-menu").getByTestId("ctx-row-format-inline")).toBeVisible();
    await page.keyboard.press("Escape");

  });

  test("Phase 2: supports source anchor drift diff + undoable sync, macro expansion, inactive #if dimming, Context Window, C struct layout & external hunk review", async ({
    page,
    workspace,
  }) => {

    await page.goto("/");
    await expect(page.getByTestId("prosemirror-editor")).toBeVisible();

    // 1. Open `code_semantics_demo.md` -> MUST NOT auto-select top Frontmatter bar or pop chip bar!
    await page.locator(".emde-tree-file", { hasText: "code_semantics_demo.md" }).click();
    await expect(page.locator(".ProseMirror h1")).toContainText("代码语义联动与工程分析");
    await page.waitForTimeout(320);
    await expect(page.locator(".emde-fm-bar.emde-chip-selected")).toHaveCount(0);
    await expect(page.getByTestId("chip-quick-bar")).toHaveCount(0);
    await expect(page.getByTestId("anchor-drifted-badge")).toBeVisible();
    await expect(page.getByTestId("status-drift-count")).toContainText("1 处漂移");

    // Clicking StatusBar `1 处漂移` opens interactive drift popover -> click item scrolls & opens inline Diff drawer!
    const driftedBlock = page.locator(".emde-codeblock-wrapper.is-drifted").first();
    const driftDrawer = driftedBlock.getByTestId("drift-diff-drawer");
    await page.getByTestId("status-drift-count").click();
    const driftPopover = page.getByTestId("status-drift-popover");
    await expect(driftPopover).toBeVisible();
    await expect(driftPopover).toContainText("UART_ComputeBrr");
    await driftPopover.locator(".emde-drift-popover-jump").first().click();
    await expect(driftPopover).toHaveCount(0);
    await expect(driftDrawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(driftDrawer).toBeHidden();

    // Clicking `已漂移` badge also directly toggles inline Hunk Diff drawer; Esc closes it cleanly!
    await page.getByTestId("anchor-drifted-badge").click();
    await expect(driftDrawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(driftDrawer).toBeHidden();

    // Open via toolbar toggle, verify JetBrains Mono + >=14px font + line numbers + syntax highlighting, then click `同步源码`!
    await driftedBlock.getByTestId("drift-sync-toggle").click();
    await expect(driftDrawer).toBeVisible();
    await expect(driftDrawer).toContainText("div_x16");
    await expect(driftDrawer.locator(".emde-diff-lno").first()).toBeVisible();
    await expect(driftDrawer.locator(".emde-diff-lines .emde-ts-keyword").first()).toBeVisible();
    await expect(driftDrawer.locator(".emde-diff-lines .emde-ts-builtin-type").first()).toBeVisible();
    const diffStyle = await driftDrawer.locator(".emde-diff-lines code").first().evaluate((el) => {
      const cs = getComputedStyle(el);
      return { fontFamily: cs.fontFamily, fontSize: Number.parseFloat(cs.fontSize) };
    });
    expect(diffStyle.fontFamily).toContain("JetBrains Mono");
    expect(diffStyle.fontSize).toBeGreaterThanOrEqual(14);
    await driftedBlock.getByTestId("drift-sync-apply").click();
    await expect(driftedBlock.locator(".cm-content")).toContainText("div_x16");
    const syncUndoToast = page.getByTestId("toast-host").locator(".emde-toast-action", { hasText: "撤销" });
    await expect(syncUndoToast).toBeVisible();
    await expect(page.getByTestId("anchor-drifted-badge")).toHaveCount(0);

    // Immediate Ctrl+Z works right away while the bottom-right undo toast is still visible (without clicking prose first!)
    await page.keyboard.press("Control+z");
    await expect(page.locator(".emde-codeblock-wrapper").first().locator(".cm-content")).not.toContainText("div_x16");
    await expect(syncUndoToast).toHaveCount(0);
    await expect(page.getByTestId("anchor-drifted-badge")).toBeVisible();

    // Immediate Ctrl+Y redo and Ctrl+Z undo also keep working without re-focusing prose
    await page.keyboard.press("Control+y");
    await expect(page.locator(".emde-codeblock-wrapper").first().locator(".cm-content")).toContainText("div_x16");
    await page.keyboard.press("Control+z");
    await expect(page.locator(".emde-codeblock-wrapper").first().locator(".cm-content")).not.toContainText("div_x16");

    // 2. Second C block: inactive `#else` and `#if 0` branches are dimmed + Light Scheme 1 vivid colors & 500 code weight (never overridden by inner Lezer spans!)
    const semBlock = page.locator(".emde-codeblock-wrapper[data-language='c']").nth(1);
    await semBlock.scrollIntoViewIfNeeded();
    await expect(semBlock.locator(".cm-line.emde-inactive-line").first()).toBeVisible();
    await expect(semBlock).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(semBlock.locator(".emde-block-toolbar")).toHaveCSS("background-color", "rgb(245, 245, 247)");
    await expect(semBlock.locator(".cm-content")).toHaveCSS("font-weight", "500");
    const paintColorOf = async (cls: string, text: string) =>
      semBlock.locator(`.cm-line .${cls}`, { hasText: new RegExp(`^${text}$`) }).first().evaluate((el) => {
        const leaf = el.querySelector("span") ?? el;
        const cs = getComputedStyle(leaf);
        return { color: cs.color, fontStyle: cs.fontStyle };
      });
    expect(await paintColorOf("emde-ts-keyword", "void")).toEqual({ color: "rgb(123, 31, 255)", fontStyle: "normal" });
    expect(await paintColorOf("emde-ts-type", "UartConfig_t")).toEqual({ color: "rgb(0, 140, 90)", fontStyle: "normal" });
    expect(await paintColorOf("emde-ts-builtin-type", "uint32_t")).toEqual({ color: "rgb(201, 93, 0)", fontStyle: "normal" });
    expect(await paintColorOf("emde-ts-parameter", "cfg")).toEqual({ color: "rgb(60, 56, 204)", fontStyle: "normal" });
    expect(await paintColorOf("emde-ts-variable", "cr1")).toEqual({ color: "rgb(9, 13, 22)", fontStyle: "normal" });
    expect(await paintColorOf("emde-ts-preproc", "USART_CR1_INIT")).toEqual({ color: "rgb(225, 29, 46)", fontStyle: "normal" });

    // Clicking inside code does NOT unexpectedly burst open Right Split; clicking explicit `布局` button opens 460px Struct Layout!
    await semBlock.locator(".cm-content").click();
    await expect(page.getByTestId("right-inspector")).toHaveCount(0);
    await semBlock.getByTestId("codeblock-struct-btn").click();
    const structCard = page.getByTestId("struct-layout-card");
    await expect(structCard).toBeVisible();
    // Zero redundant labels ("目标 ABI 对齐", duplicate "32-bit LE")
    await expect(structCard).not.toContainText("目标 ABI 对齐");
    const rightSplitBox = await page.getByTestId("right-inspector").boundingBox();
    expect(rightSplitBox!.width).toBeGreaterThanOrEqual(420);
    await expect(page.getByTestId("struct-size-UartFrameHeader_t")).toContainText("12 B");
    // Typography floor + inline field names on diagram + color-matched field text + click-to-copy check
    const structCheck = await structCard.evaluate((card) => {
      const byteEl = card.querySelector(".emde-struct-byte");
      const rowEl = card.querySelector(".emde-struct-row");
      const fnameEl = card.querySelector(".emde-struct-row.struct-tone-0 .emde-struct-fname");
      const bCs = byteEl ? getComputedStyle(byteEl) : null;
      const rCs = rowEl ? getComputedStyle(rowEl) : null;
      const fCs = fnameEl ? getComputedStyle(fnameEl) : null;
      const diagramTexts = Array.from(card.querySelectorAll(".emde-struct-byte")).map(
        (el) => el.textContent || ""
      );
      return {
        byteFont: bCs?.fontFamily ?? "",
        byteSize: bCs ? Number.parseFloat(bCs.fontSize) : 0,
        rowSize: rCs ? Number.parseFloat(rCs.fontSize) : 0,
        diagramTexts,
        fnameColor: fCs?.color ?? "",
        bodyColor: getComputedStyle(document.body).color,
      };
    });
    expect(structCheck.byteFont).toContain("JetBrains Mono");
    expect(structCheck.byteSize).toBeGreaterThanOrEqual(11.5);
    expect(structCheck.rowSize).toBeGreaterThanOrEqual(12);
    expect(structCheck.diagramTexts.some((t) => t.includes("timestamp_us"))).toBe(true);
    // Scheme A: calm neutral foreground by default; illuminates with theme accent on hover
    expect(structCheck.fnameColor).toBe(structCheck.bodyColor);
    const tsRow = structCard.locator("button.emde-struct-row", { hasText: "timestamp_us" });
    // Hovering a struct field in the breakdown list spotlights its diagram block, row offset, and column ticks!
    await tsRow.hover();
    const hoveredFnameColor = await tsRow
      .locator(".emde-struct-fname")
      .evaluate((el) => getComputedStyle(el).color);
    expect(hoveredFnameColor).not.toBe(structCheck.bodyColor);
    await expect(structCard.locator(".emde-struct-diagram")).toHaveClass(/has-hover/);
    await expect(structCard.locator(".emde-struct-fields")).toHaveClass(/has-hover/);
    await expect(structCard.locator(".emde-struct-mem-row.is-row-hover")).toHaveCount(1);
    await expect(structCard.locator(".emde-struct-col-tick.is-col-hover").first()).toBeVisible();
    await expect(structCard.locator(".emde-struct-byte.is-hover")).toContainText("timestamp_us");
    await tsRow.click();
    await expect(tsRow).toHaveClass(/is-copied/);
    await structCard.getByRole("button", { name: "pack(1)" }).click();
    await expect(page.getByTestId("struct-size-UartFrameHeader_t")).toContainText("10 B");

    // 3. Unified Ctrl+Hover Radices + Ctrl+Click Context Window with built-in Interactive Bit Inspector (zero scroll jump!)
    const macroLine = semBlock.locator(".cm-line", { hasText: "USART_CR1_INIT" }).first();
    await macroLine.scrollIntoViewIfNeeded();
    const macroCoords = await macroLine.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent || "";
        const idx = text.indexOf("USART_CR1_INIT");
        if (idx >= 0) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + "USART_CR1_INIT".length);
          const r = range.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
      }
      return null;
    });
    expect(macroCoords).not.toBeNull();
    // A1 Calm Selection: double-clicking `USART_CR1_INIT` stays quiet!
    await page.mouse.dblclick(macroCoords!.x, macroCoords!.y);
    await page.waitForTimeout(280);
    await expect(page.getByTestId("engineering-dashboard")).toHaveCount(0);

    // Ctrl+Hover on `USART_CR1_INIT` -> unified HEX / DEC / BIN radices with distinct pill colors & zero OCT
    await page.mouse.move(macroCoords!.x, macroCoords!.y);
    await page.keyboard.down("Control");
    const macroPeek = page.getByTestId("ctrl-hover-peek");
    await expect(macroPeek).toBeVisible();
    await expect(macroPeek).toContainText("200C");
    await expect(macroPeek).toContainText("8204");
    await expect(macroPeek).toContainText("0010 0000 0000 1100");
    await expect(macroPeek).not.toContainText("OCT");
    const macroKeys = await macroPeek.locator(".emde-nh-key").allTextContents();
    expect(macroKeys).toEqual(["HEX", "DEC", "BIN"]);
    const pillColors = await macroPeek.evaluate((el) => {
      const hex = el.querySelector(".emde-nh-key.kind-hex");
      const dec = el.querySelector(".emde-nh-key.kind-dec");
      const bin = el.querySelector(".emde-nh-key.kind-bin");
      return {
        hex: hex ? getComputedStyle(hex).color : "",
        dec: dec ? getComputedStyle(dec).color : "",
        bin: bin ? getComputedStyle(bin).color : "",
      };
    });
    expect(pillColors.hex).not.toBe(pillColors.dec);
    expect(pillColors.dec).not.toBe(pillColors.bin);

    const scrollBefore = await page
      .locator(".emde-document-scroll")
      .evaluate((el) => el.scrollTop);
    // Ctrl+Click `USART_CR1_INIT` -> Right Sidebar Context Window with built-in interactive per-bit 0/1 grid!
    await page.mouse.click(macroCoords!.x, macroCoords!.y);
    await page.keyboard.up("Control");
    await expect(macroPeek).toHaveCount(0);
    const ctxWin = page.getByTestId("context-window");
    await expect(ctxWin).toBeVisible();
    await expect(ctxWin).toContainText("USART_CR1_INIT");
    await expect(ctxWin).toContainText("uart.h");
    await expect(ctxWin.getByTestId("ctx-engine-tag")).toHaveText("TS");
    await expect(page.getByTestId("status-engine-btn")).toHaveAttribute("title", /Tree-sitter/);
    // Verify built-in Right Sidebar interactive bit grid (`MacroBitCard`)
    const ctxMacroCard = ctxWin.getByTestId("ctx-macro-card");
    await expect(ctxMacroCard).toBeVisible();
    await expect(ctxMacroCard.getByTestId("ctx-bit-inspector")).toBeVisible();
    await expect(ctxMacroCard.getByTestId("ctx-bit-inspector")).toContainText("[15:12]");
    await expect(ctxMacroCard.getByTestId("ctx-bit-readout")).toHaveText("Bit 13, 3, 2");
    await ctxMacroCard.getByTestId("ctx-bit-inspector").locator('button[data-bit="0"]').click();
    await expect(ctxMacroCard).toContainText("0x200D");
    await expect(ctxMacroCard).toContainText("8205");
    await expect(ctxMacroCard.getByTestId("ctx-bit-reset-btn")).toBeVisible();
    await ctxMacroCard.getByTestId("ctx-bit-reset-btn").click();
    await expect(ctxMacroCard).toContainText("0x200C");
    await expect(ctxMacroCard.getByTestId("ctx-bit-reset-btn")).toHaveCount(0);
    // Tear-off pin button pops out a pinned draggable floating calculator cleanly
    await ctxMacroCard.getByTestId("ctx-macro-tearoff-btn").click();
    const tornOut = page.getByTestId("engineering-dashboard");
    await expect(tornOut).toBeVisible();
    await expect(tornOut).toHaveClass(/is-pinned/);
    await tornOut.getByTestId("popover-pin-btn").click();
    await expect(tornOut).toHaveCount(0);
    // Context Window code MUST use JetBrains Mono >= 12.5px, uniform macro colors (no blue `#define USART_CR1_UE`),
    // transient 1.4s target-row flash (`.is-focus-line.is-focus-flash`), and keep target line visible!
    const ctxCheck = await ctxWin.evaluate((el) => {
      const codeEl = el.querySelector(".emde-ctx-code .cm-content");
      const host = el.querySelector(".emde-ctx-code") as HTMLElement | null;
      const target = el.querySelector(".emde-ctx-code .cm-line[data-target-line='true']") as HTMLElement | null;
      const cs = codeEl ? getComputedStyle(codeEl) : null;
      const hostRect = host?.getBoundingClientRect();
      const targetRect = target?.getBoundingClientRect();
      const preprocs = Array.from(el.querySelectorAll<HTMLElement>(".emde-ctx-code .emde-ts-preproc"));
      const apb = preprocs.find((n) => n.textContent === "APB2_CLK_HZ");
      const ue = preprocs.find((n) => n.textContent === "USART_CR1_UE");
      return {
        fontFamily: cs?.fontFamily ?? "",
        fontSize: cs ? Number.parseFloat(cs.fontSize) : 0,
        hasPreprocTint: preprocs.length > 0,
        hasFocusLine: Boolean(target?.classList.contains("is-focus-line")),
        hasFocusFlash: Boolean(target?.classList.contains("is-focus-flash")),
        apbClass: apb?.className ?? "",
        ueClass: ue?.className ?? "",
        targetVisible: Boolean(
          hostRect &&
            targetRect &&
            targetRect.top >= hostRect.top - 2 &&
            targetRect.bottom <= hostRect.bottom + 2
        ),
      };
    });
    expect(ctxCheck.fontFamily).toContain("JetBrains Mono");
    expect(ctxCheck.fontSize).toBeGreaterThanOrEqual(12.5);
    expect(ctxCheck.hasPreprocTint).toBe(true);
    expect(ctxCheck.hasFocusLine).toBe(true);
    expect(ctxCheck.hasFocusFlash).toBe(true);
    expect(ctxCheck.apbClass).toContain("emde-ts-preproc");
    expect(ctxCheck.ueClass).toContain("emde-ts-preproc");
    expect(ctxCheck.targetVisible).toBe(true);
    const scrollAfter = await page
      .locator(".emde-document-scroll")
      .evaluate((el) => el.scrollTop);
    expect(Math.abs(scrollAfter - scrollBefore)).toBeLessThan(2);

    // Ctrl+Click on numeric literal (`512U`) inside Context Window launches the shared Floating Bit Calculator (while dblclick stays silent!)
    const ctxNumSpan = ctxWin.locator(".emde-ctx-code .cm-line span", { hasText: /^512U$/ }).first();
    await ctxNumSpan.dblclick();
    await page.waitForTimeout(260);
    const ctxDashboard = page.getByTestId("engineering-dashboard");
    await expect(ctxDashboard).toHaveCount(0);
    await page.keyboard.down("Control");
    await ctxNumSpan.click();
    await expect(ctxDashboard).toBeVisible();
    await ctxNumSpan.hover({ position: { x: 6, y: 6 } });
    await page.waitForTimeout(310);
    await expect(page.getByTestId("ctrl-hover-peek")).toHaveCount(0);
    await page.keyboard.up("Control");
    await expect(ctxDashboard).toContainText("0200");
    await expect(ctxDashboard).toContainText("512");
    await expect(ctxDashboard.getByTestId("bit-inspector")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(ctxDashboard).toHaveCount(0);

    // Same-file same-screen inspection inside Context Window (`USART_CR1_INIT` -> `USART_CR1_UE` -> `USART_CR1_RE` in uart.h):
    // Plain left click stays non-navigating (free text selection), while unified `Ctrl+Click` updates macro card & focus line
    // IN PLACE with ZERO DOM remount/flash and ZERO breadcrumb spam!
    await ctxWin.locator(".emde-ctx-source-card").evaluate((el) => {
      (el as unknown as { __emdeSameNode?: boolean }).__emdeSameNode = true;
    });
    await ctxWin.locator(".emde-ctx-code .cm-line span", { hasText: /^USART_CR1_UE$/ }).first().click();
    await expect(ctxWin).toContainText("USART_CR1_INIT");
    await ctxWin.locator(".emde-ctx-code .cm-line span", { hasText: /^USART_CR1_UE$/ }).first().click({ modifiers: ["Control"] });
    await expect(ctxWin).toContainText("1U << 13");
    await ctxWin.locator(".emde-ctx-code .cm-line span", { hasText: /^USART_CR1_RE$/ }).first().click({ modifiers: ["Control"] });
    await expect(ctxWin).toContainText("1U << 2");
    await expect(ctxWin.getByTestId("ctx-breadcrumb")).toHaveCount(0);
    const sameCardMounted = await ctxWin.locator(".emde-ctx-source-card").evaluate(
      (el) => Boolean((el as unknown as { __emdeSameNode?: boolean }).__emdeSameNode)
    );
    expect(sameCardMounted).toBe(true);

    // Toggle wrap and widen split cleanly
    await expect(ctxWin.locator(".emde-ctx-code")).toHaveClass(/is-wrapped/);
    await ctxWin.getByTestId("ctx-wrap-toggle").click();
    await expect(ctxWin.locator(".emde-ctx-code")).not.toHaveClass(/is-wrapped/);
    await ctxWin.getByTestId("ctx-wrap-toggle").click();
    await expect(ctxWin.locator(".emde-ctx-code")).toHaveClass(/is-wrapped/);

    // 3b. Ctrl+Click struct member `baudrate` inside C code block -> jumps cleanly to `UartConfig_t.baudrate` with full-file scroll (L1 visible in DOM)!
    const memberLine = semBlock.locator(".cm-line", { hasText: "cfg->baudrate" }).first();
    await memberLine.scrollIntoViewIfNeeded();
    const memberCoords = await memberLine.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent || "";
        const idx = text.indexOf("baudrate");
        if (idx >= 0) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + "baudrate".length);
          const r = range.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
      }
      return null;
    });
    expect(memberCoords).not.toBeNull();
    // Move mouse over `baudrate` FIRST, THEN press Ctrl without moving mouse ->
    // BOTH underline AND Ctrl+Hover quick type/offset peek pill MUST appear cleanly, then hide immediately on Ctrl+Click!
    await page.mouse.move(memberCoords!.x, memberCoords!.y);
    await page.keyboard.down("Control");
    await expect(semBlock.locator(".emde-ctrl-link-hover")).toContainText("baudrate");
    const peekPill = page.getByTestId("ctrl-hover-peek");
    await expect(peekPill).toBeVisible();
    await expect(peekPill.locator(".emde-ctrl-peek-dot.kind-field")).toBeVisible();
    await expect(peekPill).toContainText("UartConfig_t");
    await expect(peekPill).toContainText("+0x00 · pack(1)");
    await expect(peekPill).toContainText("uint32_t baudrate");
    await expect(peekPill).not.toContainText("4 B");
    await expect(peekPill).not.toContainText("uart.h:");
    await page.mouse.click(memberCoords!.x, memberCoords!.y);
    await expect(peekPill).toHaveCount(0);
    await page.keyboard.up("Control");
    await expect(ctxWin).toContainText("UartConfig_t.baudrate");
    await expect(ctxWin.locator(".emde-ctx-code .cm-lineNumbers .cm-gutterElement", { hasText: /^1$/ }).first()).toBeVisible();
    await expect(ctxWin.locator(".emde-ctx-code .emde-ts-property").first()).toBeVisible();
    // Double-clicking a type token (`uint32_t`) inside Context Window MUST select strictly `"uint32_t"` on Frame 0 (zero trailing-space flash!)
    // AND RightInspector MUST have ONLY ONE close `×` button (no stacked duplicate `×` in `.emde-ctx-nav-bar`)!
    await expect(ctxWin.locator(".emde-ctx-nav-bar button[aria-label='关闭上下文窗']")).toHaveCount(0);
    const ctxTypeTok = ctxWin.locator(".emde-ctx-code .emde-ts-builtin-type", { hasText: "uint32_t" }).first();
    await ctxTypeTok.dblclick();
    const dblSelText = await page.evaluate(() => window.getSelection()?.toString() ?? "");
    expect(dblSelText).toBe("uint32_t");
    // Viewing a header file with multiple `struct` definitions in Context Window (`uart.h`) MUST expose
    // the `结构体布局` tab with compact switcher pills, render ONLY the focused struct card cleanly,
    // highlight ONLY the jumped-to `baudrate` field, and clear stale focus ring when clicking another field!
    const structTabBtn = page
      .getByTestId("right-inspector")
      .getByRole("tab", { name: "结构体布局" });
    const ctxTabBtn = page
      .getByTestId("right-inspector")
      .getByRole("tab", { name: "源码上下文" });
    await expect(structTabBtn).toBeVisible();
    await structTabBtn.click();
    const structRoot = page.getByTestId("struct-layout-card");
    await expect(structRoot).toBeVisible();
    await expect(structRoot.locator(".emde-struct-card")).toHaveCount(1);
    await expect(structRoot.locator(".emde-struct-name").first()).toHaveText("UartConfig_t");
    await expect(structRoot.locator(".emde-struct-row.is-focused-field")).toContainText("baudrate");

    // Returning straight back to Context Window without changing struct MUST NOT replay `.is-focus-flash`!
    await ctxTabBtn.click();
    await expect(ctxWin).toBeVisible();
    await expect(ctxWin.locator(".emde-ctx-code .cm-line.is-focus-flash")).toHaveCount(0);

    // Go back to Struct Layout -> clicking another field (`rx_buf_size`) clears stale focus on `baudrate` (never 2 competing highlights!)
    await structTabBtn.click();
    await structRoot.locator("button.emde-struct-row", { hasText: "rx_buf_size" }).click();
    await expect(structRoot.locator(".emde-struct-row.is-focused-field")).toHaveCount(0);

    // Switching to another struct pill (`UartFrameHeader_t`) MUST preserve strict source declaration order
    // (UartConfig_t FIRST, UartFrameHeader_t SECOND — NEVER reordered!) and returning to Context Window syncs cleanly!
    const switcher = structRoot.getByTestId("struct-switcher");
    await expect(switcher).toBeVisible();
    const pillsBefore = await switcher.locator(".emde-struct-pill-name").allTextContents();
    expect(pillsBefore).toEqual(["UartConfig_t", "UartFrameHeader_t"]);
    await switcher.getByRole("tab", { name: /UartFrameHeader_t/ }).click();
    await expect(structRoot.locator(".emde-struct-name").first()).toHaveText("UartFrameHeader_t");
    await ctxTabBtn.click();
    await expect(ctxWin).toBeVisible();
    await expect(ctxWin).toContainText("UartFrameHeader_t");
    await expect
      .poll(async () => await ctxWin.locator(".emde-ctx-code .cm-line[data-target-line='true']").count())
      .toBeGreaterThanOrEqual(6);
    // Re-entering Struct Layout while `UartFrameHeader_t` is focused in Context Window MUST STILL preserve source order!
    await structTabBtn.click();
    const pillsAfter = await structRoot.getByTestId("struct-switcher").locator(".emde-struct-pill-name").allTextContents();
    expect(pillsAfter).toEqual(["UartConfig_t", "UartFrameHeader_t"]);
    await expect(structRoot.locator(".emde-struct-name").first()).toHaveText("UartFrameHeader_t");
    await ctxTabBtn.click();
    await expect(ctxWin).toBeVisible();

    // 3b-2. Ctrl+Hover micro-dot pure-code inspector card (BOTH hover->Ctrl AND hold-Ctrl-with-repeat->move!) with unified HEX/DEC/BIN radices + bespoke EMDE right-click menu!
    await ctxWin.locator(".emde-ctx-code .cm-scroller").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    const enumTok = ctxWin.locator(".emde-ctx-code .cm-line span", { hasText: /^UART_MODE_DMA$/ }).first();
    await enumTok.scrollIntoViewIfNeeded();
    await enumTok.hover();
    await page.keyboard.down("Control");
    const peekCard = page.getByTestId("ctrl-hover-peek");
    await expect(peekCard).toBeVisible();
    await expect(peekCard.locator(".emde-ctrl-peek-dot")).toBeVisible();
    await expect(peekCard).toContainText("enum UartMode_t");
    await expect(peekCard).toContainText("UART_MODE_DMA");
    await expect(peekCard).toContainText("02");
    await expect(peekCard).toContainText("0000 0010");
    await page.keyboard.up("Control");
    await expect(peekCard).toHaveCount(0);

    // Reverse order: HOLD Ctrl FIRST (even with Windows auto-repeat keydown events!), THEN move mouse onto `USART_CR1_TE` -> MUST show non-duplicated `bit[3]` + HEX/DEC/BIN without starvation!
    await ctxWin.locator(".emde-ctx-code .cm-scroller").evaluate((el) => {
      el.scrollTop = 0;
    });
    const bitMacroTok = ctxWin.locator(".emde-ctx-code .cm-line span", { hasText: /^USART_CR1_TE$/ }).first();
    await bitMacroTok.scrollIntoViewIfNeeded();
    await page.mouse.move(10, 10);
    await page.keyboard.down("Control");
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true, repeat: true, bubbles: true }));
    });
    const macroBox = await bitMacroTok.boundingBox();
    expect(macroBox).not.toBeNull();
    await page.mouse.move(macroBox!.x + macroBox!.width / 2, macroBox!.y + macroBox!.height / 2);
    // Simulate a 1px hand tremor + another Windows Ctrl key-repeat mid-settle -> MUST NOT cancel or starve!
    await page.waitForTimeout(35);
    await page.mouse.move(macroBox!.x + macroBox!.width / 2 + 1, macroBox!.y + macroBox!.height / 2);
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true, repeat: true, bubbles: true }));
    });
    await expect(peekCard).toBeVisible();
    await expect(peekCard).toContainText("#define");
    await expect(peekCard.locator(".emde-ctrl-peek-meta")).toHaveText("bit[3]");
    await expect(peekCard).toContainText("08");
    await expect(peekCard).toContainText("0000 1000");
    await page.keyboard.up("Control");
    await expect(peekCard).toHaveCount(0);

    // Right-clicking inside Context Window opens bespoke EMDE ContextMenu with unified atomic labels!
    await ctxWin.locator(".emde-ctx-code .cm-scroller").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await enumTok.scrollIntoViewIfNeeded();
    await enumTok.click({ button: "right" });
    await expect(page.getByTestId("context-menu")).toBeVisible();
    await expect(page.getByTestId("context-menu").getByTestId("ctx-row-edit-strip")).toBeVisible();
    await expect(page.getByTestId("context-menu")).toContainText("在侧栏查看");
    await expect(page.getByTestId("context-menu").getByRole("button", { name: "全选" })).toBeVisible();
    await expect(page.getByTestId("context-menu")).toContainText("复制全部");
    await expect(page.getByTestId("context-menu")).toContainText("复制路径");
    await expect(page.getByTestId("context-menu")).toContainText("清空历史");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("context-menu")).toHaveCount(0);
    // Right-clicking a TopBar tab MUST open bespoke EMDE tab ContextMenu!
    await page.locator(".emde-tab.active").click({ button: "right" });
    await expect(page.getByTestId("context-menu")).toBeVisible();
    await expect(page.getByTestId("context-menu")).toContainText("复制路径");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("context-menu")).toHaveCount(0);
    // Global native context-menu eliminator: right-clicking blank TopBar chrome MUST preventDefault (ZERO browser menu!)
    const nativePrevented = await page.getByTestId("topbar").evaluate((el) => {
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(nativePrevented).toBe(true);

    // 3c. Cross-file jump & Prose inline-code Ctrl+Hover peek (`UART_ComputeBrr` in uart.c) ->
    // pushes real cross-file breadcrumb with working Back/Forward!
    const proseCodeSym = page.locator(".ProseMirror code.emde-inline-code", { hasText: "UART_ComputeBrr" }).first();
    await proseCodeSym.scrollIntoViewIfNeeded();
    await proseCodeSym.hover();
    await page.keyboard.down("Control");
    await expect(page.locator("html")).toHaveClass(/emde-ctrl-pressed/);
    await expect(page.getByTestId("ctrl-hover-peek")).toBeVisible();
    await expect(page.getByTestId("ctrl-hover-peek")).toContainText("UART_ComputeBrr");
    await proseCodeSym.click({ modifiers: ["Control"] });
    await page.keyboard.up("Control");
    await expect(page.getByTestId("ctrl-hover-peek")).toHaveCount(0);
    await expect(ctxWin).toContainText("UART_ComputeBrr");
    await expect(ctxWin.locator(".emde-ctx-code .cm-lineNumbers .cm-gutterElement", { hasText: /^1$/ }).first()).toBeVisible();
    await expect(ctxWin.getByTestId("ctx-breadcrumb")).toContainText("UART_ComputeBrr");
    await expect(ctxWin.getByTestId("ctx-back-btn")).toBeEnabled();
    await ctxWin.getByTestId("ctx-back-btn").click();
    await expect(ctxWin).toContainText("uart.h");
    await expect(ctxWin.getByTestId("ctx-forward-btn")).toBeEnabled();
    await ctxWin.getByTestId("ctx-forward-btn").click();
    await expect(ctxWin).toContainText("UART_ComputeBrr");
    // Right-clicking Context Window -> `清空历史` clears breadcrumbs WITHOUT closing the right sidebar!
    await ctxWin.locator(".emde-ctx-code").click({ button: "right" });
    await page.getByTestId("context-menu").getByRole("button", { name: "清空历史" }).click();
    await expect(ctxWin).toBeVisible();
    await expect(ctxWin).toContainText("UART_ComputeBrr");
    await expect(ctxWin.getByTestId("ctx-breadcrumb")).toHaveCount(0);

    // 4. External file change Hunk Review modal + Local History snapshots via Ctrl+K
    const h1 = page.locator(".ProseMirror h1").first();
    await h1.scrollIntoViewIfNeeded();
    await h1.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" LOCAL");
    // Simulate external disk write on the now-dirty document
    const curDisk = await workspace.readFile("docs/code_semantics_demo.md");
    await workspace.externalWrite(
      "docs/code_semantics_demo.md",
      `${curDisk}\n\n## 3. 外部新增验证节\n\n来自外部脚本写入。\n`
    );
    const reviewBtn = page.getByTestId("toast-host").getByRole("button", { name: "按块审查" });
    await expect(reviewBtn).toBeVisible();
    await reviewBtn.click();
    const hunkModal = page.getByTestId("hunk-review-modal");
    await expect(hunkModal).toBeVisible();
    await expect(hunkModal).toContainText("外部新增验证节");
    await page.getByTestId("hunk-apply-all").click();
    await expect(hunkModal).toHaveCount(0);
    await expect(page.locator(".ProseMirror")).toContainText("外部新增验证节");

    // Open Local History snapshots from Ctrl+K (verify zero full-screen backdrop blur -> instant open!)
    const tPalette0 = Date.now();
    await page.keyboard.press("Control+k");
    await expect(page.getByTestId("command-palette")).toBeVisible();
    await expect(page.locator(".emde-palette-input-row input")).toBeFocused();
    expect(Date.now() - tPalette0).toBeLessThan(600);
    const paletteBlur = await page
      .getByTestId("command-palette")
      .evaluate((el) => getComputedStyle(el).backdropFilter);
    expect(paletteBlur).toBe("none");
    await page.locator(".emde-palette-input-row input").fill("历史快照");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("hunk-review-modal")).toBeVisible();
    await expect(page.getByTestId("history-snapshot-list")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("hunk-review-modal")).toHaveCount(0);

  });
});
