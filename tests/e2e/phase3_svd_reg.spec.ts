import { expect, test } from "./fixtures";

test.describe("Phase 3.2 SVD & Register Views (reg / regdiff)", () => {
  test("decodes STM32F407.svd registers, flips bits live with writeback, and highlights regdiff", async ({
    page,
    workspace,
  }) => {
    const md = [
      "# Phase 3.2 SVD Register Test",
      "",
      "```reg",
      "# svd: auto",
      "USART1->CR1 = 0x0000000C",
      "```",
      "",
      "```regdiff",
      "# svd: auto",
      "USART1->CR1",
      "expect: 0x0000200C",
      "actual: 0x0000000C",
      "```",
      "",
    ].join("\n");

    await workspace.writeFile("docs/svd_reg_test.md", md);
    await workspace.setSession([{ path: "docs/svd_reg_test.md" }], "docs/svd_reg_test.md");

    await page.goto("/");

    const regViewer = page.getByTestId("emde-reg-viewer").first();
    await expect(regViewer).toBeVisible({ timeout: 10000 });
    await expect(regViewer).toContainText("0x4001100C");
    await expect(regViewer).toContainText("STM32F407");
    await expect(regViewer.getByTestId("emde-reg-value")).toHaveText("0x0000000C");

    // Wait for finite mount/view entrance animations to finish before sampling baseline Y
    await page.evaluate(async () => {
      const finite = document.getAnimations().filter((a) => {
        const iters = a.effect?.getComputedTiming().iterations;
        return typeof iters === "number" && Number.isFinite(iters);
      });
      await Promise.all(finite.map((a) => a.finished.catch(() => undefined)));
    });

    // Upper [31:16] Reserved bits auto-collapse on USART1->CR1 (fields only in [15:0]) and expand cleanly
    const upperToggle = regViewer.getByTestId("reg-upper-toggle");
    await expect(upperToggle).toBeVisible();
    await upperToggle.click();
    await expect(regViewer.getByTestId("reg-bit-31")).toBeVisible();

    // Auto-folded zero fields (>10 fields) expand cleanly on click so all 15 fields are visible
    const expandFieldsBtn = regViewer.getByTestId("reg-expand-fields");
    if (await expandFieldsBtn.count()) {
      await expandFieldsBtn.click();
    }

    // Hovering across seamless equal-width bit cells must NOT shift field list or drop hover state
    const regList = regViewer.getByTestId("emde-reg-list");
    const yBefore = (await regList.boundingBox())!.y;
    const bit13Box = (await regViewer.getByTestId("reg-bit-13").boundingBox())!;
    const bit12Box = (await regViewer.getByTestId("reg-bit-12").boundingBox())!;
    // Seamless equal-width cells: zero gap between bit 13 and bit 12, identical cell widths
    expect(Math.abs(bit13Box.x + bit13Box.width - bit12Box.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(bit13Box.width - bit12Box.width)).toBeLessThanOrEqual(1);
    await page.mouse.move(bit13Box.x + bit13Box.width / 2, bit13Box.y + bit13Box.height / 2);
    expect((await regList.boundingBox())!.y).toBe(yBefore);
    // Boundary seam between bit 13 and bit 12 keeps hover steady without flicker-off
    await page.mouse.move(bit13Box.x + bit13Box.width - 1, bit13Box.y + bit13Box.height / 2);
    await expect(regViewer.getByTestId("reg-field-UE")).toHaveClass(/is-hover/);
    await regViewer.getByTestId("reg-bit-31").hover();
    expect((await regList.boundingBox())!.y).toBe(yBefore);

    // Click bit 13 (UE) -> live value flips to 0x0000200C and writeback button appears
    await regViewer.getByTestId("reg-bit-13").click();
    await expect(regViewer.getByTestId("emde-reg-value")).toHaveText("0x0000200C");
    const writebackBtn = regViewer.getByTestId("emde-reg-writeback");
    await expect(writebackBtn).toBeVisible();
    await writebackBtn.click();
    await expect(writebackBtn).toHaveCount(0);

    // RegDiff viewer highlights the 1-bit UE difference with seamless bit grid
    const regDiff = page.getByTestId("emde-regdiff-viewer").first();
    await expect(regDiff).toBeVisible();
    await expect(regDiff).toContainText("1 位差异");
    await expect(regDiff).toContainText("UE");
    await expect(regDiff.getByTestId("reg-bit-13")).toHaveClass(/is-diff-fail/);
  });
});
