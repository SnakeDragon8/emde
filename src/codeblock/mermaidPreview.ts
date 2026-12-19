import type { ThemeMode } from "@/types/emde";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";

type MermaidModule = typeof import("mermaid");
let mermaidLoader: Promise<MermaidModule> | null = null;

function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidLoader) {
    mermaidLoader = import("mermaid");
  }
  return mermaidLoader;
}

export async function renderMermaidToSvg(code: string, theme: ThemeMode): Promise<string> {
  const mod = await loadMermaid();
  const mermaid = mod.default;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: theme === "dark" ? "dark" : theme === "sepia" ? "neutral" : "default",
  });
  const id = `emde-mmd-${Math.random().toString(36).slice(2, 9)}`;
  const { svg } = await mermaid.render(id, code);
  return svg;
}

export interface MountMermaidSvgOptions {
  previewContainer: HTMLElement;
  cmContainer: HTMLElement;
  bodyEl: HTMLElement;
  svgHtml: string;
  isError: boolean;
  animate: boolean;
  fromHeight: number;
  onDoubleClickToSource: () => void;
}

export function mountMermaidSvgInto(opts: MountMermaidSvgOptions): void {
  const container = document.createElement("div");
  container.className = "emde-mermaid-box";
  container.addEventListener("dblclick", (e) => {
    e.preventDefault();
    e.stopPropagation();
    opts.onDoubleClickToSource();
  });
  if (opts.isError) {
    const errDiv = document.createElement("div");
    errDiv.className = "emde-mermaid-err";
    errDiv.textContent = opts.svgHtml;
    container.appendChild(errDiv);
  } else {
    container.innerHTML = opts.svgHtml;
  }

  opts.previewContainer.innerHTML = "";
  opts.previewContainer.appendChild(container);
  opts.cmContainer.style.display = "none";
  opts.previewContainer.style.display = "block";

  if (opts.animate && opts.fromHeight > 0) {
    animateHeightTransition(opts.bodyEl, opts.fromHeight);
    replayViewFadeIn(opts.previewContainer);
  }
}
