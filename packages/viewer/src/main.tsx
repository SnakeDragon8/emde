import React from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "@/themes/tokens.css";
import "@/themes/light.css";
import "@/themes/dark.css";
import "@/themes/sepia.css";
import "@/styles/struct-layout.css";
import "@/styles/hardware-viewers.css";
import "./viewer.css";
import { ViewerApp, type FrozenExportPayload } from "./ViewerApp";

function bootOfflineViewer(): void {
  const payloadEl = document.getElementById("emde-export-payload");
  const rootEl = document.getElementById("emde-viewer-root");
  if (!payloadEl || !rootEl) return;

  try {
    const payload = JSON.parse(payloadEl.textContent || "{}") as FrozenExportPayload;
    createRoot(rootEl).render(React.createElement(ViewerApp, { payload }));
  } catch (err) {
    rootEl.textContent = `无法解析导出文档快照：${err instanceof Error ? err.message : String(err)}`;
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootOfflineViewer, { once: true });
} else {
  bootOfflineViewer();
}
