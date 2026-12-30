import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "./fixtures";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQzwAEjDAGNgGAJgMDFf1f3k4AAAAASUVORK5CYII=",
  "base64"
);

test.describe("Phase 3.4 WaveDrom & Offline Single-File Interactive HTML Export", () => {
  test("renders WaveDrom live and exports 100% offline interactive HTML with zero network calls", async ({
    page,
    context,
    workspace,
  }) => {
    // Prepare layered annotation sidecar
    const assetsDir = path.join(workspace.root, ".emde", "assets");
    const annDir = path.join(workspace.root, ".emde", "annotations");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(annDir, { recursive: true });
    fs.writeFileSync(path.join(assetsDir, "board_export.png"), TINY_PNG);
    fs.writeFileSync(
      path.join(assetsDir, "dual_auto.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#ffffff"/><text x="8" y="25" fill="#0f172a">AUTO_LIGHT</text></svg>'
    );
    fs.writeFileSync(
      path.join(assetsDir, "dual_auto_dark.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#141820"/><text x="8" y="25" fill="#f8fafc">AUTO_DARK</text></svg>'
    );
    fs.writeFileSync(
      path.join(assetsDir, "dual_gh_light.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#ffffff"/><text x="8" y="25" fill="#0f172a">GH_LIGHT</text></svg>'
    );
    fs.writeFileSync(
      path.join(assetsDir, "dual_gh_dark.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#141820"/><text x="8" y="25" fill="#f8fafc">GH_DARK</text></svg>'
    );
    fs.writeFileSync(path.join(annDir, "board_export.annotated.png"), TINY_PNG);
    fs.writeFileSync(
      path.join(annDir, "board_export.emde.ann.json"),
      JSON.stringify(
        {
          schemaVersion: "1.0",
          baseImage: "../assets/board_export.png",
          baseHash: "",
          annotations: [
            {
              id: "ex1",
              type: "box",
              rect: [120, 120, 480, 480],
              color: "#2f80ed",
              label: "隔离 CAN 收发芯片",
              links: { reg: "USART1->CR1" },
            },
          ],
        },
        null,
        2
      )
    );

    const md = [
      "---",
      "title: Phase 3.4 离线导出全功能验收",
      "svd: firmware/CMSIS/STM32F407.svd",
      "---",
      "",
      "# Phase 3.4 交互式离线导出验收",
      "",
      "## 1. 数学公式与结构体",
      "",
      "控制频率公式：$f_{pwm} = 20\\text{ kHz}$",
      "",
      "```c",
      "typedef struct {",
      "    uint16_t frame_id;",
      "    uint8_t flags;",
      "    uint32_t timestamp_us;",
      "} ExportCanFrame_t;",
      "```",
      "",
      "## 2. Hex 协议解包与 Diff",
      "",
      "```hex",
      "# crc: crc16-modbus range=0..-2 check=-2..endian:le",
      "# fields: u8 sof; u16le rpm; u16le crc;",
      "AA 10 27 1C 3A",
      "```",
      "",
      "```hexdiff",
      "AA 01 02 03",
      "---",
      "AA 01 FF 02 03",
      "```",
      "",
      "## 3. SVD 寄存器与 Diff",
      "",
      "```reg",
      "# svd: auto",
      "USART1->CR1 = 0x0000200C",
      "```",
      "",
      "```regdiff",
      "# svd: auto",
      "USART1->CR1",
      "expect: 0x0000200C",
      "actual: 0x0000000C",
      "```",
      "",
      "## 4. WaveDrom 时序与分层标注",
      "",
      "```wavedrom",
      "{",
      '  signal: [',
      '    { name: "SPI_CLK", wave: "p....." },',
      '    { name: "SPI_CS#", wave: "10..1.", node: ".a..b." },',
      '    { name: "MOSI",    wave: "x.34x.", data: ["CMD", "DATA"] }',
      "  ],",
      '  edge: ["a~>b t_frame"],',
      '  head: { text: "SPI Burst Read", tick: 0 }',
      "}",
      "```",
      "",
      "![板卡标注](../.emde/annotations/board_export.annotated.png#emde-ann=board_export.emde.ann.json)",
      "",
      "![离线自动配对图](../.emde/assets/dual_auto.svg)",
      "",
      "![离线显式浅图](../.emde/assets/dual_gh_light.svg#gh-light-mode-only)",
      "",
      "![离线显式深图](../.emde/assets/dual_gh_dark.svg#gh-dark-mode-only)",
      "",
    ].join("\n");

    await workspace.writeFile("docs/export_demo.md", md);
    await workspace.setSession([{ path: "docs/export_demo.md" }], "docs/export_demo.md");
    await page.goto("/");

    // 1. Scroll Section 4 into viewport so IntersectionObserver mounts WaveDrom live inside EMDE editor
    await page.getByRole("heading", { name: "4. WaveDrom 时序与分层标注" }).scrollIntoViewIfNeeded();
    const waveBlock = page.locator(".emde-codeblock-wrapper[data-language='wavedrom']").first();
    const waveInEditor = waveBlock.getByTestId("emde-wavedrom-viewer");
    await expect(waveInEditor).toBeVisible({ timeout: 10000 });
    await expect(waveInEditor.locator("svg")).toBeVisible();
    await expect(waveInEditor).toContainText("SPI_CLK");

    // 1b. Hovering over waveform plot activates vertical alignment cursor, leaving hides it
    const waveSvg = waveInEditor.locator("svg");
    await waveSvg.scrollIntoViewIfNeeded();
    const waveSvgBox = await waveSvg.boundingBox();
    expect(waveSvgBox).not.toBeNull();
    if (waveSvgBox) {
      await waveSvg.hover({
        position: {
          x: Math.round(waveSvgBox.width * 0.6),
          y: Math.round(waveSvgBox.height * 0.6),
        },
      });
      await expect(waveInEditor.locator(".emde-wd-cursor")).toBeVisible();
      await page.mouse.move(10, 10);
      await expect(waveInEditor.locator(".emde-wd-cursor")).toBeHidden();
    }

    // 1c. Header expand button (`⤢`) opens WaveDrom inside native fullscreen Lightbox
    const waveExpandBtn = waveBlock.getByTestId("codeblock-expand-btn");
    await expect(waveExpandBtn).toBeVisible();
    await waveExpandBtn.click();
    await expect(page.getByTestId("image-lightbox")).toBeVisible();
    await expect(page.getByTestId("lightbox-svg-diagram").locator("svg")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("image-lightbox")).toHaveCount(0);

    // 2. TopBar `⋯` menu exposes "导出交互式 HTML…"
    await page.getByTestId("topbar-more-btn").click();
    await expect(page.getByTestId("menu-export-html")).toBeVisible();
    await page.keyboard.press("Escape");

    // 3. Export via real Rust `export_interactive_html` IPC command
    const outPath = path.join(workspace.root, "export_demo.html");
    const exportRes = await page.evaluate(
      async ({ markdown, outputPath }) => {
        const internals = (
          window as unknown as {
            __TAURI_INTERNALS__: {
              invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
            };
          }
        ).__TAURI_INTERNALS__;
        return internals.invoke("export_interactive_html", {
          markdown,
          title: "Phase 3.4 离线导出全功能验收",
          theme: "light",
          docPath: "docs/export_demo.md",
          outputPath,
          mermaidSvgs: {},
        });
      },
      { markdown: md, outputPath: outPath }
    );

    const typedRes = exportRes as { outputPath: string; bytesWritten: number; warnings: string[] };
    expect(typedRes.bytesWritten).toBeGreaterThan(50_000);
    expect(fs.existsSync(outPath)).toBe(true);

    // 4. Open exported single-file HTML in a strictly offline Playwright page (block ALL HTTP/HTTPS!)
    const offlinePage = await context.newPage();
    const blockedNetworkUrls: string[] = [];
    const offlineErrors: string[] = [];

    offlinePage.on("console", (msg) => {
      if (msg.type() === "error") offlineErrors.push(msg.text());
    });
    offlinePage.on("pageerror", (err) => {
      offlineErrors.push(err.message);
    });

    await offlinePage.route("**/*", (route) => {
      const url = route.request().url();
      if (/^https?:\/\//i.test(url)) {
        blockedNetworkUrls.push(url);
        return route.abort("internetdisconnected");
      }
      return route.continue();
    });

    await offlinePage.goto(pathToFileURL(outPath).href, { waitUntil: "load" });

    // Offline shell + TOC + Theme switch + dual-theme SVG switching (both auto-suffix and #gh-*-mode-only)
    const viewer = offlinePage.getByTestId("emde-offline-viewer");
    await expect(viewer).toBeVisible({ timeout: 10000 });
    await expect(offlinePage.getByTestId("viewer-toc")).toContainText("1. 数学公式与结构体");

    const autoLightImg = viewer.locator('img[alt="离线自动配对图"][data-theme-only="light"]');
    const autoDarkImg = viewer.locator('img[alt="离线自动配对图"][data-theme-only="dark"]');
    const ghLightImg = viewer.locator('img[alt="离线显式浅图"]');
    const ghDarkImg = viewer.locator('img[alt="离线显式深图"]');

    await expect(autoLightImg).toBeVisible();
    await expect(autoDarkImg).toBeHidden();
    await expect(ghLightImg).toBeVisible();
    await expect(ghDarkImg).toBeHidden();

    await offlinePage.getByTestId("viewer-theme-dark").click();
    await expect(offlinePage.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(autoLightImg).toBeHidden();
    await expect(autoDarkImg).toBeVisible();
    await expect(autoDarkImg).toHaveAttribute("data-dark-adapt", "original");
    await expect(autoDarkImg).toHaveCSS("filter", "none");
    await expect(ghLightImg).toBeHidden();
    await expect(ghDarkImg).toBeVisible();
    await expect(ghDarkImg).toHaveCSS("filter", "none");

    // Printing from Dark theme in offline HTML forces light images only
    await offlinePage.emulateMedia({ media: "print" });
    await expect(autoLightImg).toBeVisible();
    await expect(autoDarkImg).toBeHidden();
    await expect(ghLightImg).toBeVisible();
    await expect(ghDarkImg).toBeHidden();
    await offlinePage.emulateMedia({ media: "screen" });

    await offlinePage.getByTestId("viewer-theme-sepia").click();
    await expect(offlinePage.locator("html")).toHaveAttribute("data-theme", "sepia");
    await expect(autoLightImg).toBeVisible();
    await expect(autoDarkImg).toBeHidden();

    // KaTeX math rendered offline
    await expect(viewer.locator(".katex").first()).toBeVisible();

    // C struct layout drawer toggles offline
    await viewer.getByRole("button", { name: /布局/ }).click();
    await expect(viewer).toContainText("ExportCanFrame_t");

    // HexViewer & HexDiffViewer render offline
    await expect(viewer.getByTestId("emde-hex-viewer")).toBeVisible();
    await expect(viewer.getByTestId("emde-hex-viewer")).toContainText("rpm");
    await expect(viewer.getByTestId("emde-hexdiff-viewer")).toBeVisible();

    // RegViewer renders AND interactive bit-13 flip works offline!
    const regViewer = viewer.getByTestId("emde-reg-viewer");
    await expect(regViewer).toBeVisible();
    await expect(regViewer.getByTestId("emde-reg-value")).toHaveText("0x0000200C");
    await regViewer.getByTestId("reg-bit-13").click();
    await expect(regViewer.getByTestId("emde-reg-value")).toHaveText("0x0000000C");

    // RegDiffViewer renders offline
    await expect(viewer.getByTestId("emde-regdiff-viewer")).toBeVisible();
    await expect(viewer.getByTestId("emde-regdiff-viewer")).toContainText("UE");

    // WaveDrom SVG renders offline
    const offlineWave = viewer.getByTestId("emde-wavedrom-viewer");
    await expect(offlineWave.locator("svg")).toBeVisible();
    await expect(offlineWave).toContainText("SPI_CLK");

    // Layered annotation renders offline with embedded base64 image + vector label
    const offlineAnn = viewer.getByTestId("emde-annotation-canvas");
    await expect(offlineAnn).toBeVisible();
    await expect(offlineAnn).toContainText("隔离 CAN 收发芯片");
    const imgSrc = await offlineAnn.locator("img").getAttribute("src");
    expect(imgSrc).toMatch(/^data:image\/png;base64,/);

    // Strictly zero network requests and zero console/page errors!
    expect(blockedNetworkUrls).toEqual([]);
    expect(offlineErrors).toEqual([]);

    await offlinePage.close();
  });
});
