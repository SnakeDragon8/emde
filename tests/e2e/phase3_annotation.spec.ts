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
              rect: [100, 150, 450, 550],
              color: "#e5484d",
              label: "USART1 收发器",
              note: "外接隔离光耦",
              links: { reg: "USART1->CR1" },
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

    // Layered annotation renders inside document with label pill
    const annCanvas = page.getByTestId("emde-annotation-canvas").first();
    await expect(annCanvas).toBeVisible({ timeout: 10000 });
    await expect(annCanvas).toContainText("USART1 收发器");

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
