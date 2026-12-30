import { test, expect } from "./fixtures";

test("Phase 4.1–4.4: memmap, calc writeback, PDF slice, EasyEDA viewer/netlist, HW contract proofread, and cross-domain Ctrl+K", async ({
  page,
  workspace,
}) => {
  await workspace.writeFile(
    "docs/phase4_workbench.md",
    [
      "# Phase 4 综合测试",
      "",
      "## Flash 分区",
      "",
      "```memmap",
      "bank: Flash",
      "origin: 0x08000000",
      "total: 512K",
      "regions:",
      '  - { name: "Bootloader", offset: 0x00000, size: 32K, used: 24K, access: "RX" }',
      '  - { name: "App_A",      offset: 0x08000, size: 224K, used: 184K, access: "RX" }',
      '  - { name: "App_B",      offset: 0x40000, size: 224K, access: "RX" }',
      '  - { name: "Param",      offset: 0x78000, size: 32K, access: "RW" }',
      "```",
      "",
      "## 越界检测样例",
      "",
      "```memmap",
      "bank: SRAM",
      "origin: 0x20000000",
      "total: 64K",
      "regions:",
      '  - { name: "Heap",  offset: 0x0000, size: 48K }',
      '  - { name: "Stack", offset: 0x8000, size: 48K }',
      "```",
      "",
      "## 工程参数计算",
      "",
      "```calc",
      "# title: TIM1 PWM 核算",
      "f_clk = 168MHz",
      "psc = 0         # @range(0, 15, 1) 预分频",
      "arr = 4199      # @range(1000, 8400, 1) 自动重装载",
      "f_pwm = f_clk / (2 * (psc + 1) * (arr + 1)) # @unit(Hz)",
      "assert f_pwm == 20kHz +/- 0.5%",
      "```",
      "",
      "## Datasheet PDF 切片",
      "",
      "![TIM1 互补输出时序](../datasheets/STM32F407_Excerpt.pdf#page=1&rect=60,140,940,510)",
      "",
      "## 嘉立创原理图嵌入",
      "",
      "![FOC 驱动原理图](../assets/foc_power_fallback.png#emde-eda=../hardware/foc_power.epro2&doc=SCH_Power&focus=U1,U2)",
      "",
      "## 引脚契约表",
      "",
      "| 位号 | 引脚 | 网络 |",
      "| --- | --- | --- |",
      "| `U1` | `PA8` | `PWM_UH` |",
      "| `U1` | `PB12` | `MISMATCHED_NET` |",
      "",
    ].join("\n")
  );

  await workspace.setSession([{ path: "docs/phase4_workbench.md" }], "docs/phase4_workbench.md");
  await page.goto("/");
  await page.waitForSelector(".ProseMirror");

  // 1. Phase 4.1: MemMap renders both clean & error vertical stacks accurately
  const memmaps = page.getByTestId("emde-memmap-viewer");
  await expect(memmaps).toHaveCount(2);
  await expect(memmaps.nth(0)).toHaveAttribute("data-status", "ok");
  await expect(memmaps.nth(0).getByTestId("emde-memmap-status")).toContainText("512 KB");
  await expect(memmaps.nth(0)).toContainText("0x08000000");
  await expect(memmaps.nth(0)).toContainText("Bootloader");
  await expect(memmaps.nth(1)).toHaveAttribute("data-status", "error");
  await expect(memmaps.nth(1).getByTestId("emde-memmap-error-pill")).toContainText("校验异常");
  await expect(memmaps.nth(1)).toContainText("重叠");

  // 2. Phase 4.1: Calc Scheme C renders KPI deck, quiet OK state, click-to-edit & SI override writeback
  const calc = page.getByTestId("emde-calc-viewer");
  await expect(calc).toContainText("TIM1 PWM 核算");
  await expect(calc).toContainText("20 kHz");
  await expect(calc).toHaveAttribute("data-status", "ok");
  await expect(calc.getByTestId("emde-calc-error-pill")).toHaveCount(0);

  await calc.getByRole("button", { name: "psc 参数值" }).click();
  const pscInput = calc.getByRole("textbox", { name: "psc 参数值" });
  await pscInput.fill("1");
  await pscInput.press("Enter");
  await expect(calc).toContainText("10 kHz");
  await expect(calc).toHaveAttribute("data-status", "error");
  await expect(calc.getByTestId("emde-calc-error-pill")).toContainText("1 项未满足");
  await calc.getByTestId("emde-calc-writeback").click();
  await expect(calc).toContainText("10 kHz");

  // 3. Phase 4.2: Datasheet PDF Figure Card + Full Workbench (TextLayer, Outline TOC, Search, 1-click Page Link)
  const pdfEmbed = page.getByTestId("emde-pdf-crop-embed");
  await pdfEmbed.scrollIntoViewIfNeeded();
  const pdfCanvas = pdfEmbed.locator("canvas.emde-pdf-crop-canvas");
  await expect(pdfCanvas).toBeVisible({ timeout: 15000 });
  const box = await pdfCanvas.boundingBox();
  expect(box && box.width > 120 && box.height > 40).toBeTruthy();
  await expect(pdfEmbed).toContainText("TIM1 互补输出时序");
  await expect(pdfEmbed).toContainText("STM32F407_Excerpt.pdf · P.1 / 2");

  await pdfEmbed.locator(".emde-pdf-stage").click();
  const pdfInspector = page.getByTestId("pdf-inspector-pane");
  await expect(pdfInspector).toBeVisible({ timeout: 10000 });
  await expect(pdfInspector).toContainText("STM32F407_Excerpt.pdf");
  await expect(pdfInspector.getByTestId("pdf-rect-overlay")).toBeVisible();

  // Selectable TextLayer renders real datasheet text
  await expect(pdfInspector.getByTestId("pdf-text-layer")).toContainText("TIM1_BDTR", {
    timeout: 10000,
  });

  // Outline / Bookmarks drawer jumps straight to Page 2
  await pdfInspector.getByTestId("pdf-outline-btn").click();
  const outlinePanel = pdfInspector.getByTestId("pdf-outline-panel");
  await expect(outlinePanel).toContainText("2.4 Flash Memory Map");
  await outlinePanel.getByRole("button", { name: /2\.4 Flash Memory Map/ }).click();
  await expect(pdfInspector.getByLabel("PDF 页码")).toHaveValue("2");

  // Full-document progressive search finds hits across pages and jumps to match
  await pdfInspector.getByTestId("pdf-search-btn").click();
  await pdfInspector.getByTestId("pdf-search-input").fill("TIM1_BDTR");
  await expect(pdfInspector.getByTestId("pdf-search-hits")).toContainText("P.1", {
    timeout: 10000,
  });
  await expect(pdfInspector.getByLabel("PDF 页码")).toHaveValue("1");

  // One-click page link insertion writes valid relative path into active Markdown document
  await pdfInspector.getByTestId("pdf-insert-link-btn").click();
  await expect(page.locator(".ProseMirror a[href='../datasheets/STM32F407_Excerpt.pdf#page=1']")).toBeVisible();

  // 4. Phase 4.3: EasyEDA Figure Card & Netlist Workbench (Overview, Breadcrumb, Pin Table insert, Live Viewer)
  const edaEmbed = page.getByTestId("emde-eda-embed");
  await edaEmbed.scrollIntoViewIfNeeded();
  await expect(edaEmbed.getByTestId("emde-eda-chip-U1")).toBeVisible();
  await edaEmbed.getByTestId("emde-eda-chip-U1").click();

  const edaInspector = page.getByTestId("eda-inspector-pane");
  await expect(edaInspector).toBeVisible({ timeout: 10000 });
  await expect(edaInspector).toContainText("STM32F407VGT6");
  await expect(edaInspector).toContainText("PWM_UH");
  await expect(edaInspector).toContainText("FOC_BKIN");

  // One-click generate & insert verified Markdown pin table into active document
  await edaInspector.getByTestId("eda-insert-pin-table-btn").click();
  await expect(page.locator(".ProseMirror table").last()).toContainText("PWM_UH");

  // Clicking a net inside EdaInspectorPane transitions to Net view showing all endpoints
  await edaInspector.getByRole("button", { name: "PWM_UH", exact: true }).click();
  await expect(edaInspector).toContainText("2 端点");
  await expect(edaInspector).toContainText("U2");

  // Breadcrumb back navigates U2/Net -> U1 -> Project Overview with Components/Nets tabs & Insert Schematic button
  await edaInspector.getByTestId("eda-back-btn").click();
  await expect(edaInspector).toContainText("STM32F407VGT6");
  await edaInspector.getByTestId("eda-back-btn").click();
  await expect(edaInspector.getByTestId("eda-project-overview")).toBeVisible();
  await expect(edaInspector.getByTestId("eda-insert-schematic-btn")).toBeVisible();

  // Toggle live interactive EasyEDA viewer and confirm same-origin iframe mounts cleanly
  const liveBtn = edaEmbed.getByTestId("emde-eda-toggle-live");
  if (await liveBtn.isVisible()) {
    await edaEmbed.hover();
    await liveBtn.click();
  }
  const edaIframe = edaEmbed.locator("iframe.emde-eda-iframe");
  await expect(edaIframe).toBeVisible({ timeout: 15000 });
  await expect(edaEmbed.locator(".emde-eda-status.is-error")).toHaveCount(0);

  // 5. Phase 4.3 + 4.1: Proofread mode catches memmap overlap/overflow + HW-SW pin contract conflict
  await page.getByRole("button", { name: "校对" }).click();
  const proofreadPane = page.locator(".emde-inspector-body");
  await expect(proofreadPane).toContainText("软硬件契约冲突", { timeout: 10000 });
  await expect(proofreadPane).toContainText("FOC_BKIN");
  await expect(proofreadPane).toContainText("内存分区校验");

  // Switch back to Read mode
  await page.getByRole("button", { name: "深度读" }).click();

  // 6. Phase 4.4: Cross-dimensional Ctrl+K Scheme B (Scope Pills + Live Preview Pane)
  await page.keyboard.press("Control+k");
  const palette = page.getByTestId("command-palette");
  await expect(palette).toBeVisible();
  const paletteInput = palette.locator("input");

  await paletteInput.fill("%TIM1 BDTR");
  const svdItem = palette.locator(".emde-palette-item[data-category='svd']").first();
  await expect(svdItem).toBeVisible({ timeout: 10000 });
  await expect(svdItem).toContainText("TIM1->BDTR");
  const previewPane = palette.getByTestId("palette-preview-pane");
  await expect(previewPane).toContainText("TIM1->BDTR");
  await expect(previewPane).toContainText("0x40010044");
  await svdItem.click();
  await expect(palette).toBeHidden();
  await expect(page.getByTestId("emde-svd-inspector")).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId("emde-svd-inspector")).toContainText("BDTR");

  await page.keyboard.press("Control+k");
  await expect(palette).toBeVisible();
  await palette.locator(".emde-palette-scope-pill[data-scope='eda']").click();
  await paletteInput.fill("DRV8301");
  const edaItem = palette.locator(".emde-palette-item[data-category='eda']").first();
  await expect(edaItem).toBeVisible({ timeout: 10000 });
  await expect(edaItem).toContainText("U2");
  await expect(palette.getByTestId("palette-preview-pane")).toContainText("DRV8301");
  await edaItem.click();
  await expect(palette).toBeHidden();
  await expect(page.getByTestId("eda-inspector-pane")).toContainText("DRV8301");
});

test("Phase 4 offline single-file HTML export renders memmap and calc with zero network", async ({
  page,
  workspace,
}) => {
  await workspace.writeFile(
    "docs/phase4_export.md",
    [
      "# Phase 4 离线导出",
      "",
      "```memmap",
      "bank: Flash",
      "origin: 0x08000000",
      "total: 256K",
      "regions:",
      '  - { name: "Boot", offset: 0x00000, size: 32K }',
      '  - { name: "App",  offset: 0x08000, size: 224K }',
      "```",
      "",
      "```calc",
      "# title: 采样电阻功耗",
      "i_rms = 10A",
      "r_shunt = 5mOhm",
      "p_loss = i_rms^2 * r_shunt # @unit(W)",
      "assert p_loss <= 1W",
      "```",
      "",
    ].join("\n")
  );

  await workspace.setSession([{ path: "docs/phase4_export.md" }], "docs/phase4_export.md");
  await page.goto("/");
  await page.waitForSelector(".ProseMirror");
  await expect(page.getByTestId("emde-memmap-viewer")).toContainText("0x08000000");
  await expect(page.getByTestId("emde-calc-viewer")).toContainText("500 mW");

  // Invoke native Rust single-file HTML exporter via bridge
  const md = await workspace.readFile("docs/phase4_export.md");
  const exportRes = await page.evaluate(
    async ({ wsRoot, markdown }) => {
      const tauri = (
        window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
          };
        }
      ).__TAURI_INTERNALS__;
      const outPath = `${wsRoot}/docs/phase4_offline.html`;
      return (await tauri.invoke("export_interactive_html", {
        markdown,
        title: "Phase 4 Offline Export",
        theme: "dark",
        docPath: "docs/phase4_export.md",
        outputPath: outPath,
        mermaidSvgs: {},
      })) as { outputPath: string; bytesWritten: number; warnings: string[] };
    },
    { wsRoot: workspace.root, markdown: md }
  );

  expect(exportRes.bytesWritten).toBeGreaterThan(20_000);
  const html = await workspace.readFile("docs/phase4_offline.html");

  // Open exported HTML in strict zero-network offline context
  const offlinePage = await page.context().newPage();
  const netRequests: string[] = [];
  const consoleErrors: string[] = [];
  offlinePage.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  await offlinePage.route(/^https?:\/\//i, (route) => {
    netRequests.push(route.request().url());
    return route.abort();
  });

  await offlinePage.setContent(html, { waitUntil: "domcontentloaded" });
  await expect(offlinePage.getByTestId("emde-offline-viewer")).toBeVisible();
  await expect(offlinePage.getByTestId("emde-memmap-viewer")).toContainText("Boot");
  await expect(offlinePage.getByTestId("emde-memmap-viewer")).toContainText("0x08000000");
  await expect(offlinePage.getByTestId("emde-calc-viewer")).toContainText("500 mW");
  await expect(offlinePage.getByTestId("emde-calc-viewer")).toHaveAttribute("data-status", "ok");
  await expect(offlinePage.getByTestId("emde-calc-error-pill")).toHaveCount(0);
  expect(netRequests).toEqual([]);
  expect(consoleErrors).toEqual([]);
  await offlinePage.close();
});
