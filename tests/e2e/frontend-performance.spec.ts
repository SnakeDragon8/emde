import { expect, testWithoutRustWorkspace as test } from "./fixtures";

test("late save keeps newer edits dirty and offscreen C++ gets syntax and semantics", async ({ page }) => {
  await page.addInitScript(() => {
    const root = "D:/mock";
    const path = "demo.md";
    let doc = "# Start\n\n" + Array.from({ length: 60 }, (_, i) =>
      "\u0060\u0060\u0060cpp\n#if 0\nint x" + i + ";\n#endif\n\u0060\u0060\u0060").join("\n\n");
    localStorage.setItem("emde:autoSave", "true");
    localStorage.setItem("emde:sessions:v1", JSON.stringify([{ root, tabs: [{ path, ratio: 0 }], active: path }]));
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        unregisterCallback() {},
        invoke: async (cmd: string, args: { content: string; code: string }) => {
          if (cmd === "open_workspace") return { workspaceRoot: root, config: {}, hasConfig: false };
          if (cmd === "open_workspace_bundle") {
            return {
              status: "loaded",
              discovery: { workspaceRoot: root, config: {}, hasConfig: false },
              tree: [{ name: path, relPath: path, isDir: false, children: [] }],
              files: { [path]: doc },
            };
          }
          if (cmd === "list_workspace_tree") return [{ name: path, relPath: path, isDir: false, children: [] }];
          if (cmd === "read_markdown_file") return doc;
          if (cmd === "write_markdown_file") {
            if (!sessionStorage.getItem("saved")) {
              sessionStorage.setItem("pending", args.content);
              await new Promise(resolve => window.addEventListener("finish-save", resolve, { once: true }));
            }
            doc = args.content;
            sessionStorage.setItem("saved", doc);
          }
          if (cmd === "stat_workspace_file") return { exists: true, mtimeMs: 1 };
          if (cmd === "get_input_method_state") return null;
          if (cmd === "get_code_engine_status") return { mode: "static-fallback" };
          if (cmd === "analyze_code_syntax") {
            if (args.code.includes("x59")) sessionStorage.setItem("last", "yes");
            return { spans: [{ startByte: 6, endByte: 9, kind: "keyword" }], folds: [] };
          }
          if (cmd === "highlight_code") {
            if (args.code.includes("x59")) sessionStorage.setItem("last", "yes");
            return [{ startByte: 6, endByte: 9, kind: "keyword" }];
          }
          if (cmd === "analyze_code_semantics") return { inactiveRegions: [{ startLine: 2, endLine: 2 }] };
          return [];
        },
      },
    });
  });
  await page.goto("/");
  await page.locator(".ProseMirror h1").click();
  await page.keyboard.press("End");
  await page.keyboard.type("A");
  await page.keyboard.press("Control+s");
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("pending"))).toContain("StartA");
  await page.keyboard.type("B");
  await page.evaluate(() => window.dispatchEvent(new Event("finish-save")));
  await expect(page.locator(".emde-toast").first()).toContainText("已保存");
  await expect(page.locator(".emde-tab-dirty")).toHaveCount(1);
  // The earlier save must not suppress the newer edit's pending autosave.
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("saved"))).toContain("StartAB");
  await expect(page.locator(".emde-tab-dirty")).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("last"))).toBeNull();
  // Off-screen code blocks render lightweight static placeholders instead of eagerly mounting 60 CM6 EditorViews
  const initialCmCount = await page.locator(".emde-codeblock-wrapper .cm-editor").count();
  const initialPlaceholderCount = await page.locator(".emde-codeblock-wrapper .emde-cm-placeholder").count();
  expect(initialCmCount).toBeLessThan(20);
  expect(initialPlaceholderCount).toBeGreaterThan(30);

  const last = page.locator(".emde-codeblock-wrapper").last();
  await last.scrollIntoViewIfNeeded();
  await expect(last.locator(".cm-editor")).toBeVisible();
  await expect(last.locator(".emde-inactive-line .emde-ts-keyword")).toHaveText("int");
  await page.getByTestId("toggle-editor-mode").click();
  await expect(page.locator(".emde-print-source")).toContainText("StartAB");
});
