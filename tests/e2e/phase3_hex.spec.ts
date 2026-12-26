import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures";

test.describe("Phase 3.1 Byte-Stream (hex / hexdiff)", () => {
  test("renders hex DSL + CRC pass, hexdiff realignment, and 1 MB external binary virtual scroll", async ({
    page,
    workspace,
  }) => {
    // Write a real 1 MiB binary fixture inside the workspace
    const binPath = path.join(workspace.root, "dump_1mb.bin");
    const bigBuf = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < bigBuf.length; i += 256) {
      bigBuf[i] = 0xaa;
      bigBuf[i + 1] = 0x55;
      bigBuf[i + 2] = (i >> 8) & 0xff;
      bigBuf[i + 3] = (i >> 16) & 0xff;
    }
    fs.writeFileSync(binPath, bigBuf);

    const md = [
      "# Phase 3.1 Hex Test",
      "",
      "```hex",
      "# fields: u16be head; u8 flags { 0..3 mode; 7 err; }; u8 len;",
      "#   if mode == 2 { q15le gain; u8 payload[len - 2]; } else { u8 payload[len]; }",
      "#   u16le crc;",
      "# verify: crc16-modbus range=0..-2 target=-2.. endian=le",
      "AA 55 82 04 00 40 11 22 AD 76",
      "```",
      "",
      "```hexdiff",
      "AA 55 01 02 03 04 05 06",
      "---",
      "AA 55 FF 01 02 03 04 05 06",
      "```",
      "",
      "```hex",
      "# file: dump_1mb.bin",
      "```",
      "",
    ].join("\n");

    await workspace.writeFile("docs/hex_test.md", md);
    await workspace.setSession([{ path: "docs/hex_test.md" }], "docs/hex_test.md");

    await page.goto("/");

    // 0. Guard against TopBar segmented button wrap regression
    const writeModeBox = await page.getByTestId("mode-write").boundingBox();
    expect(writeModeBox).not.toBeNull();
    expect(writeModeBox!.height).toBeLessThanOrEqual(30);

    // 1. Inline hex block renders Protocol Frame Strip (Scheme 1) with CRC-16 MODBUS pass,
    //    closed offsets, raw bytes only (zero redundant value column), and floating calculator on click
    const hexViewers = page.getByTestId("emde-hex-viewer");
    const firstHex = hexViewers.first();
    await expect(firstHex).toBeVisible({ timeout: 10000 });
    await expect(firstHex.locator(".emde-hex-verify-badge.is-pass")).toContainText("0x76AD");
    await expect(firstHex.getByTestId("emde-hex-frame-strip")).toBeVisible();
    await expect(firstHex).toContainText("gain");
    await expect(firstHex).toContainText("00 40");
    await expect(firstHex).toContainText("[0:1]");
    await expect(firstHex).toContainText("[3:0]");
    await expect(firstHex.locator(".emde-hex-bitbar")).toHaveCount(0);

    // Plain click selects whole `gain` field cleanly WITHOUT popping the floating calculator;
    // clicking outside in prose immediately clears the highlight
    const gainSeg = firstHex.locator(".emde-hex-seg", { hasText: "gain" });
    const gainHeader = gainSeg.locator(".emde-hex-seg-name");
    await gainHeader.click();
    await expect(gainSeg).toHaveClass(/is-active/);
    const dashboard = page.getByTestId("engineering-dashboard");
    await expect(dashboard).toHaveCount(0);
    await page.getByRole("heading", { name: "Phase 3.1 Hex Test" }).click();
    await expect(gainSeg).not.toHaveClass(/is-active/);

    // Ctrl+Hover on field header shows decoded 16-bit Q15 quick-peek
    await gainHeader.hover();
    await page.keyboard.down("Control");
    const peek = page.getByTestId("ctrl-hover-peek");
    await expect(peek).toBeVisible();
    await expect(peek).toContainText("gain [4:5]");
    await expect(peek).toContainText("Q15 = 0.5");
    await expect(peek).toContainText("4000");

    // Ctrl+Click on field header opens 16-bit floating calculator; Escape closes & deselects
    await gainHeader.click({ modifiers: ["Control"] });
    await page.keyboard.up("Control");
    await expect(dashboard).toBeVisible();
    await expect(dashboard).toContainText("16-bit");
    await expect(dashboard).toContainText("Q15");
    await expect(dashboard).toContainText("0.5");
    await expect(dashboard).toContainText("4000");
    await page.keyboard.press("Escape");
    await expect(dashboard).toHaveCount(0);
    await expect(gainSeg).not.toHaveClass(/is-active/);

    // Scheme 1A: Multi-byte `crc` (AD 76) supports INDEPENDENT per-byte inspection (`AD` -> 8-bit 173, `76` -> 8-bit 118 ASCII 'v')
    // while its field header still inspects the full 16-bit LE value (`76AD` -> 30381)
    const byteAd = firstHex.locator('.emde-hex-byte[data-byte-offset="8"]');
    const byte76 = firstHex.locator('.emde-hex-byte[data-byte-offset="9"]');
    await byteAd.hover();
    await page.keyboard.down("Control");
    await expect(peek).toBeVisible();
    await expect(peek).toContainText("crc [8] · 8-bit");
    await expect(peek).toContainText("173");
    await expect(peek).toContainText("1010 1101");
    await byteAd.click({ modifiers: ["Control"] });
    await page.keyboard.up("Control");
    await expect(dashboard).toBeVisible();
    await expect(dashboard).toContainText("8-bit");
    await expect(dashboard).toContainText("173");
    await expect(dashboard).toContainText("1010 1101");
    await page.keyboard.press("Escape");
    await expect(dashboard).toHaveCount(0);

    await byte76.hover();
    await page.keyboard.down("Control");
    await expect(peek).toBeVisible();
    await expect(peek).toContainText("crc [9] · 8-bit");
    await expect(peek).toContainText("118");
    await expect(peek).toContainText("'v'");
    await page.keyboard.up("Control");

    // Plain click `head` header twice -> selects then toggles off cleanly
    const headSeg = firstHex.locator(".emde-hex-seg", { hasText: "head" });
    const headHeader = headSeg.locator(".emde-hex-seg-name");
    await headHeader.click();
    await expect(headSeg).toHaveClass(/is-active/);
    await headHeader.click();
    await expect(headSeg).not.toHaveClass(/is-active/);

    // Scheme 2A: Switch structured hex block in-place to Dump + ASCII mode and verify Ctrl+Hover & Ctrl+Click on canvas byte
    const dumpTab = firstHex.getByRole("tab", { name: "Dump" });
    const fieldsTab = firstHex.getByRole("tab", { name: "字段" });
    await expect(fieldsTab).toHaveAttribute("aria-selected", "true");
    await dumpTab.click();
    await expect(dumpTab).toHaveAttribute("aria-selected", "true");
    await expect(firstHex.getByTestId("emde-hex-dump-view")).toBeVisible();
    const dumpCanvas = firstHex.locator("canvas");
    await expect(dumpCanvas).toBeVisible();
    const cBox = (await dumpCanvas.boundingBox())!;
    // Byte [9] (`76`, col 9) on row 0: hexStart=62, cellW=25 (or 22 when <560), midGap=10
    const cellW = cBox.width < 560 ? 22 : 25;
    const byte9X = cBox.x + 12 + (4 * 8 + 18) + 9 * cellW + 10 + cellW / 2;
    const row0Y = cBox.y + 26 + 4 + 13;
    await page.mouse.move(byte9X, row0Y);
    await page.keyboard.down("Control");
    await expect(peek).toBeVisible();
    await expect(peek).toContainText("crc [9] · 8-bit");
    await expect(peek).toContainText("118");
    await expect(peek).toContainText("'v'");
    await page.mouse.click(byte9X, row0Y);
    await page.keyboard.up("Control");
    await expect(dashboard).toBeVisible();
    await expect(dashboard).toContainText("8-bit");
    await expect(dashboard).toContainText("118");
    await expect(dashboard).toContainText("'v'");
    await page.keyboard.press("Escape");
    await expect(dashboard).toHaveCount(0);
    // Switch cleanly back to Fields view
    await fieldsTab.click();
    await expect(firstHex.getByTestId("emde-hex-frame-strip")).toBeVisible();

    // 2. HexDiff block renders stacked A/B byte-aligned diff (Scheme A) with zero OFFSET clutter on inline frames
    const diffViewer = page.getByTestId("emde-hexdiff-viewer").first();
    await expect(diffViewer).toBeVisible();
    await expect(diffViewer).toContainText("+1");
    await expect(diffViewer).not.toContainText("-0");
    await expect(diffViewer).not.toContainText("基准");
    await expect(diffViewer).not.toContainText("对比");
    await expect(diffViewer.locator(".emde-hexdiff-ruler")).toHaveCount(0);
    await expect(diffViewer.locator(".emde-hexdiff-cell.kind-gap")).toHaveCount(1);
    const maxColDrift = await diffViewer.evaluate((el) => {
      const lines = Array.from(el.querySelectorAll(".emde-hexdiff-line"));
      if (lines.length < 2) return 999;
      const aCells = Array.from(lines[0].querySelectorAll(".emde-hexdiff-cell"));
      const bCells = Array.from(lines[1].querySelectorAll(".emde-hexdiff-cell"));
      return Math.max(
        ...aCells.map((a, i) =>
          Math.abs(a.getBoundingClientRect().left - bCells[i].getBoundingClientRect().left)
        )
      );
    });
    expect(maxColDrift).toBeLessThanOrEqual(0.5);

    // 3. 1 MB external binary file mounts via Raw Bytes pagination without freezing
    const bigViewer = hexViewers.nth(1);
    await expect(bigViewer).toBeVisible();
    await expect(bigViewer).toContainText("1.00 MB");
    const scrollBox = bigViewer.locator(".emde-hex-canvas-scroll");
    await expect(scrollBox).toBeVisible();
    await scrollBox.evaluate((el) => {
      el.scrollTop = el.scrollHeight / 2;
    });
    await page.waitForTimeout(150);
    await expect(bigViewer.locator("canvas")).toBeVisible();
  });
});
