import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures";

// Minimal valid 2x2 PNG bytes
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQzwAEjDAGNgGAJgMDFf1f3k4AAAAASUVORK5CYII=",
  "base64"
);

test.describe("Phase 3.3 Layered Annotation (.emde.ann.json) & Agent Rules", () => {
  test("renders layered annotations, opens studio to add/save box + composited PNG, and generates AGENTS.md", async ({
    page,
    workspace,
  }) => {
    // Prepare immutable base image + .emde.ann.json sidecar inside workspace
    const assetsDir = path.join(workspace.root, ".emde", "assets");
    const annDir = path.join(workspace.root, ".emde", "annotations");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(annDir, { recursive: true });
    fs.writeFileSync(path.join(assetsDir, "board_demo.png"), TINY_PNG);
    fs.writeFileSync(path.join(annDir, "board_demo.annotated.png"), TINY_PNG);
    fs.writeFileSync(
      path.join(annDir, "board_demo.emde.ann.json"),
      JSON.stringify(
        {
          schemaVersion: "1.0",
          baseImage: "../assets/board_demo.png",
          baseHash: "",
          annotations: [
            {
              id: "a1",
              type: "box",
              rect: [100, 150, 260, 550],
              color: "#e5484d",
              label: "USART1 收发器",
              note: "外接隔离光耦",
              links: { reg: "USART1->CR1" },
            },
            {
              id: "a2",
              type: "box",
              rect: [190, 150, 420, 550],
              color: "#059669",
              label: "电阻限流网络",
              note: "与 1 号区域标签相邻重叠",
            },
            {
              id: "a3",
              type: "callout",
              point: [180, 350],
              number: 3,
              color: "#2563eb",
              label: "内部节点",
            },
          ],
        },
        null,
        2
      )
    );

    const md = [
      "# Phase 3.3 Annotation Test",
      "",
      "![板卡标注](../.emde/annotations/board_demo.annotated.png#emde-ann=board_demo.emde.ann.json)",
      "",
    ].join("\n");

    await workspace.writeFile("docs/ann_test.md", md);
    await workspace.setSession([{ path: "docs/ann_test.md" }], "docs/ann_test.md");
    await page.goto("/");

    // Layered annotation renders inside document with label pills
    const annCanvas = page.getByTestId("emde-annotation-canvas").first();
    await expect(annCanvas).toBeVisible({ timeout: 10000 });
    await expect(annCanvas).toContainText("USART1 收发器");
    await expect(annCanvas).toContainText("电阻限流网络");

    // Selecting earlier annotation a1 elevates its pill z-index and SVG top overlay above later a2,
    // and fades out colliding callout a3 inside a1's box.
    const pill1 = annCanvas.locator('.emde-ann-label-pill[data-ann-id="a1"]');
    const pill2 = annCanvas.locator('.emde-ann-label-pill[data-ann-id="a2"]');
    const pin3 = annCanvas.locator('.emde-ann-callout-pin[data-ann-id="a3"]');
    await expect(pill2).toBeVisible();
    await expect(pin3).toBeVisible();
    await pill1.click();
    await expect(pill1).toHaveClass(/is-selected/);
    await expect(pill2).not.toHaveClass(/is-selected/);
    await expect(pin3).toHaveClass(/is-collision-hidden/);
    await expect(pin3).toHaveCSS("opacity", "0");
    const zOrder = await annCanvas.evaluate(() => {
      const p1 = document.querySelector('.emde-ann-label-pill[data-ann-id="a1"]') as HTMLElement | null;
      const p2 = document.querySelector('.emde-ann-label-pill[data-ann-id="a2"]') as HTMLElement | null;
      const topLayer = document.querySelector(".emde-ann-svg .emde-ann-top-layer.is-selected");
      const r1 = p1?.getBoundingClientRect();
      const r2 = p2?.getBoundingClientRect();
      const pillsOverlap =
        Boolean(r1 && r2) &&
        Math.min(r1!.right, r2!.right) - Math.max(r1!.left, r2!.left) > 1 &&
        Math.min(r1!.bottom, r2!.bottom) - Math.max(r1!.top, r2!.top) > 1;
      return {
        z1: p1 ? Number(getComputedStyle(p1).zIndex) : 0,
        z2: p2 ? Number(getComputedStyle(p2).zIndex) : 0,
        pillsOverlap,
        hasTopSvgOverlay: Boolean(topLayer),
      };
    });
    expect(zOrder.z1).toBeGreaterThan(zOrder.z2);
    expect(zOrder.hasTopSvgOverlay).toBe(true);
    expect(zOrder.pillsOverlap).toBe(false);

    // Clicking empty canvas background clears selection and restores colliding pin a3
    const stageBox = await annCanvas.locator(".emde-ann-stage").boundingBox();
    expect(stageBox).not.toBeNull();
    await page.mouse.click(stageBox!.x + stageBox!.width * 0.9, stageBox!.y + stageBox!.height * 0.9);
    await expect(pill1).not.toHaveClass(/is-selected/);
    await expect(pin3).not.toHaveClass(/is-collision-hidden/);

    // Hovering earlier annotation a1 (when nothing is selected) also elevates it above later a2
    await pill1.hover();
    await expect(pill1).toHaveClass(/is-hovered/);
    const hoverOrder = await annCanvas.evaluate(() => {
      const p1 = document.querySelector('.emde-ann-label-pill[data-ann-id="a1"]') as HTMLElement | null;
      const p2 = document.querySelector('.emde-ann-label-pill[data-ann-id="a2"]') as HTMLElement | null;
      return {
        z1: p1 ? Number(getComputedStyle(p1).zIndex) : 0,
        z2: p2 ? Number(getComputedStyle(p2).zIndex) : 0,
      };
    });
    expect(hoverOrder.z1).toBeGreaterThan(hoverOrder.z2);

    // Click "放大标注" to open Full-Viewport Annotation Studio
    await page.locator(".emde-ann-embed .emde-tb-accent").click();
    const studio = page.getByTestId("emde-ann-studio-modal");
    await expect(studio).toBeVisible();

    // Edit label and save -> atomically persists JSON and composited PNG
    const labelInput = studio.getByTestId("ann-prop-label");
    await labelInput.fill("USART1 隔离接口");
    await studio.getByTestId("ann-studio-save").click();
    await expect(studio).toHaveCount(0);

    // Verify updated label rendered and saved to disk
    await expect(annCanvas).toContainText("USART1 隔离接口");
    const savedJson = JSON.parse(
      fs.readFileSync(path.join(annDir, "board_demo.emde.ann.json"), "utf8")
    ) as { annotations: Array<{ label: string }> };
    expect(savedJson.annotations[0].label).toBe("USART1 隔离接口");
    expect(fs.statSync(path.join(annDir, "board_demo.annotated.png")).size).toBeGreaterThan(20);

    // Trigger Ctrl+K -> 生成 Agent 协作规则 (AGENTS.md)
    await page.keyboard.press("Control+k");
    const paletteInput = page.getByTestId("command-palette").locator("input");
    await expect(paletteInput).toBeVisible();
    await paletteInput.fill("AGENTS.md");
    await page.keyboard.press("Enter");

    await expect
      .poll(() => fs.existsSync(path.join(workspace.root, "AGENTS.md")))
      .toBe(true);
    const agentsMd = fs.readFileSync(path.join(workspace.root, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("<!-- emde:agent-rules:start -->");
    expect(agentsMd).toContain(".emde.ann.json");
  });
});
