import {
  mountInteractiveWaveDrom,
  renderWaveDromDiagram,
} from "@/viewer/wavedrom/renderWaveDrom";
import type { InteractiveCodeBlockSpec, InteractiveViewerContext } from "./codeBlockPlugins";

function mountWaveDromBlockViewer(ctx: InteractiveViewerContext) {
  ctx.previewContainer.textContent = "";
  const hostEl = document.createElement("div");
  hostEl.className = "emde-wavedrom-plugin-host";
  let disposeCanvas: (() => void) | null = null;

  try {
    const diagram = renderWaveDromDiagram(ctx.code);
    ctx.previewContainer.appendChild(hostEl);
    disposeCanvas = mountInteractiveWaveDrom(
      hostEl,
      diagram,
      ctx.isReadOnly ? undefined : ctx.onDoubleClickToSource
    );
  } catch (err) {
    const warnBox = document.createElement("div");
    warnBox.className = "emde-hex-warnings";
    warnBox.setAttribute("data-testid", "emde-wavedrom-error");
    const item = document.createElement("div");
    item.className = "emde-hex-warn-item";
    const span = document.createElement("span");
    span.textContent = `WaveDrom 解析错误：${err instanceof Error ? err.message : String(err)}`;
    item.appendChild(span);
    warnBox.appendChild(item);
    hostEl.appendChild(warnBox);
    ctx.previewContainer.appendChild(hostEl);
  }

  return {
    // Pure CSS-token SVG adapts automatically to light/sepia/dark with zero DOM teardown
    onThemeChange: () => {},
    destroy: () => {
      disposeCanvas?.();
      disposeCanvas = null;
      hostEl.remove();
    },
  };
}

export const wavedromPlugin: InteractiveCodeBlockSpec = {
  id: "wavedrom",
  languages: ["wavedrom", "wavejson"],
  defaultPreview: ({ hasContent }) => hasContent,
  usesScrollPassthrough: false,
  supportsExtract: false,
  supportsDarkAdapt: false,
  mountViewer: mountWaveDromBlockViewer,
  slashItem: {
    id: "wavedrom",
    label: "WaveDrom 硬件时序图",
    keywords: ["wavedrom", "wave", "timing", "spi", "pwm", "shixu"],
    hint: "wavedrom",
    iconKind: "wavedrom",
  },
  insertItem: {
    kind: "wavedrom",
    label: "WaveDrom 时序图",
  },
  langPresets: [{ info: "wavedrom", aliases: ["wavejson"] }],
  defaultTemplate: {
    language: "wavedrom",
    info: "wavedrom",
    live: false,
    code: `{
  signal: [
    { name: "CLK",  wave: "p......." },
    { name: "CS#",  wave: "10.....1" },
    { name: "MOSI", wave: "x.3456.x", data: ["CMD", "A1", "A0", "D0"] },
    { name: "MISO", wave: "x...=.zx", data: ["RESP"] }
  ],
  head: { text: "SPI Read Timing", tick: 0 }
}`,
  },
};
