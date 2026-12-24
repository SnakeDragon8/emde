import { test, expect } from "./fixtures";

test("reloads tabs and independent reading positions, skips missing entries", async ({ page, workspace }) => {
  await page.goto("/");
  const scroll = page.locator(".emde-document-scroll");
  const first = page.locator(".emde-tab", { hasText: "uart_design.md" });
  await expect(first).toBeVisible();
  const move = async (ratio: number) => {
    await scroll.evaluate((el, r) => { el.scrollTop = (el.scrollHeight - el.clientHeight) * r; }, ratio);
    await expect.poll(() => page.evaluate(() => {
      const [session] = JSON.parse(localStorage.getItem("emde:sessions:v1") ?? "[]");
      return session?.tabs.find((tab: {path: string}) => tab.path === session.active)?.ratio;
    })).toBeCloseTo(ratio, 1);
  };
  const position = () => scroll.evaluate(el => el.scrollTop / (el.scrollHeight - el.clientHeight));
  await move(0.25);
  await page.locator(".emde-tree-file", { hasText: "code_semantics_demo.md" }).click();
  await expect(page.locator(".emde-tab.active")).toContainText("code_semantics_demo.md");
  await move(0.65);
  await page.evaluate(() => {
    const key = "emde:sessions:v1";
    const [saved] = JSON.parse(localStorage.getItem(key)!);
    saved.tabs.unshift({ path: "gone.md", ratio: 1 });
    localStorage.setItem(key, JSON.stringify([{ root: "/missing", tabs: [] }, saved]));
  });
  await page.reload();
  await expect(page.locator(".emde-tab")).toHaveCount(2);
  await expect(page.locator(".emde-tab.active")).toContainText("code_semantics_demo.md");
  await expect.poll(position).toBeCloseTo(0.65, 1);
  await page.getByTestId("toggle-editor-mode").click();
  const source = page.locator(".emde-source-editor .cm-scroller");
  await expect(source).toBeVisible();
  await expect.poll(() => source.evaluate(el => el.scrollTop / (el.scrollHeight - el.clientHeight))).toBeCloseTo(0.65, 1);
  await source.evaluate(el => { el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.4; });
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("emde:sessions:v1")!)[0].tabs[1].ratio)).toBeCloseTo(0.4, 1);
  await page.getByTestId("toggle-editor-mode").click();
  await expect.poll(position).toBeCloseTo(0.4, 1);
  await first.click();
  await expect.poll(position).toBeCloseTo(0.25, 1);
  await page.keyboard.press("Control+k");
  await page.locator(".emde-palette-input-row input").fill("最近工作区");
  await expect(page.locator(".emde-palette-item")).toHaveCount(1);
  await expect(page.locator(".emde-palette-item")).toContainText(workspace.root);
  await expect(page.locator(".emde-toast")).toHaveCount(0);
});

test("switches recent desktop roots with the same document path via the Tauri bridge", async ({ page }) => {
  await page.addInitScript(() => {
    const roots = ["D:/alpha", "D:/beta"];
    const key = "emde:sessions:v1";
    if (!sessionStorage.getItem("__emde_alpha_seeded")) {
      sessionStorage.setItem("__emde_alpha_seeded", "1");
      localStorage.setItem(key, JSON.stringify(roots.map(root => ({
        root, tabs: [{ path: "notes.md", ratio: 0 }], active: "notes.md",
      }))));
    }
    let root = "";
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        unregisterCallback: () => {},
        invoke: async (cmd: string, args: { path: string }) => {
          if (cmd === "open_workspace") {
            root = args.path;
            return { workspaceRoot: root, config: {}, hasConfig: false };
          }
          if (cmd === "open_workspace_bundle") {
            root = args.path;
            return {
              status: "loaded",
              discovery: { workspaceRoot: root, config: {}, hasConfig: false },
              tree: [{ name: "notes.md", relPath: "notes.md", isDir: false, children: [] }],
              files: { "notes.md": "# " + root },
            };
          }
          if (cmd === "list_workspace_tree") return [{ name: "notes.md", relPath: "notes.md", isDir: false, children: [] }];
          if (cmd === "analyze_code_syntax") return { spans: [], folds: [] };
          if (cmd === "read_markdown_file") return "# " + root;
          if (cmd === "stat_workspace_file") return { exists: true, mtimeMs: 0 };
          if (cmd === "get_code_engine_status") return { mode: "static-fallback" };
          return [];
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    });
  });
  await page.goto("/");
  await expect(page.locator(".ProseMirror h1")).toHaveText("D:/alpha");
  await page.keyboard.press("Control+k");
  await page.locator(".emde-palette-input-row input").fill("最近工作区");
  await page.locator(".emde-palette-item", { hasText: "D:/beta" }).click();
  await expect(page.locator(".ProseMirror h1")).toHaveText("D:/beta");
  await page.reload();
  await expect(page.locator(".ProseMirror h1")).toHaveText("D:/beta");
});

test("theme colors and print layout include complete code without editor chrome", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".ProseMirror h1")).toBeVisible();
  const palettes = new Set<string>();
  for (const theme of ["light", "sepia", "dark"]) {
    const colors = await page.evaluate(theme => {
      document.documentElement.dataset.theme = theme;
      const style = getComputedStyle(document.documentElement);
      return ["blue","green","violet","amber","rose","cyan","surface-glass","fg","bg"].map(
        token => style.getPropertyValue("--emde-" + token).trim());
    }, theme);
    expect(colors.every(Boolean)).toBe(true);
    const luminance = (hex: string) => {
      const channels = hex.slice(1).match(/../g)!.map(pair => parseInt(pair, 16) / 255)
        .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    };
    const bg = luminance(colors[8]);
    for (const token of colors.slice(0, 6)) {
      const fg = luminance(token);
      expect((Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
    palettes.add(colors.join());
  }
  expect(palettes.size).toBe(3);
  await page.emulateMedia({ media: "print" });
  await expect(page.getByTestId("topbar")).toBeHidden();
  await expect(page.locator(".emde-document-scroll")).toHaveCSS("padding-bottom", "0px");
  await expect(page.locator(".emde-print-source").first()).toContainText("huart->flags");
  await expect(page.locator(".emde-print-source").first()).toBeVisible();
  await expect(page.locator(".emde-print-source .emde-ts-keyword").first()).toHaveCSS("color", "rgb(123, 31, 255)");
  const pdf = await page.pdf({ format: "A4" });
  expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
  await page.emulateMedia({ media: "screen" });
  await expect(page.locator(".emde-print-source")).toHaveCount(0);

  // Verify TopBar `⋯` document menu exposes Print / Export PDF & Ctrl+K searches "打印"
  await page.getByTestId("topbar-more-btn").click();
  await expect(page.getByTestId("menu-print-pdf")).toBeVisible();
  await expect(page.getByTestId("menu-print-pdf")).toContainText("打印 / 导出 PDF");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("topbar-more-menu")).toHaveCount(0);

  await page.keyboard.press("Control+k");
  await page.locator(".emde-palette-input-row input").fill("打印");
  await expect(page.locator(".emde-palette-item").first()).toContainText("打印 / 导出 PDF");
  await page.keyboard.press("Escape");
});

test("offers one-click crash draft recovery for unsaved drafts after abnormal exit", async ({ page }) => {
  await page.addInitScript(() => {
    if (window.top !== window) return;
    localStorage.setItem(
      "emde:drafts:v1",
      JSON.stringify([
        {
          id: "untitled:1",
          relPath: "未命名.md",
          name: "未命名.md",
          content: "# 断电前的未保存草稿\n\n重要调试记录 0xCAFE",
          savedContent: "",
          workspaceRoot: null,
          isUntitled: true,
          updatedAt: Date.now(),
        },
      ])
    );
  });
  await page.goto("/");
  await expect(page.getByTestId("status-draft-recovery-btn")).toBeVisible();
  await page.getByTestId("status-draft-recovery-btn").click();
  await expect(page.getByTestId("status-draft-recovery")).toHaveCount(0);
  await expect(page.locator(".emde-tab.active")).toContainText("未命名.md");
  await expect(page.locator(".ProseMirror")).toContainText("重要调试记录 0xCAFE");
});
