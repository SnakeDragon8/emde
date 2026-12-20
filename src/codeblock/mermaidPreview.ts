import type { ThemeMode } from "@/types/emde";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";

type MermaidModule = typeof import("mermaid");
let mermaidLoader: Promise<MermaidModule> | null = null;
let lastInitializedTheme: ThemeMode | null = null;
let mermaidSandboxEl: HTMLDivElement | null = null;
const MAX_MERMAID_CACHE = 64;
const sharedMermaidCache = new Map<string, string>();

function makeMermaidCacheKey(code: string, theme: ThemeMode): string {
  return `${theme}\0${code}`;
}

export function getCachedMermaidSvg(code: string, theme: ThemeMode): string | undefined {
  const key = makeMermaidCacheKey(code, theme);
  const hit = sharedMermaidCache.get(key);
  if (hit !== undefined) {
    sharedMermaidCache.delete(key);
    sharedMermaidCache.set(key, hit);
  }
  return hit;
}

function getMermaidSandbox(): HTMLDivElement | undefined {
  if (typeof document === "undefined") return undefined;
  if (!mermaidSandboxEl || !mermaidSandboxEl.isConnected) {
    const el = document.createElement("div");
    el.setAttribute("aria-hidden", "true");
    el.style.cssText =
      "position:fixed;left:-99999px;top:0;width:1200px;visibility:hidden;pointer-events:none;contain:layout style;";
    document.body.appendChild(el);
    mermaidSandboxEl = el;
  }
  return mermaidSandboxEl;
}

function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidLoader) {
    mermaidLoader = import("mermaid");
  }
  return mermaidLoader;
}

export async function renderMermaidToSvg(code: string, theme: ThemeMode): Promise<string> {
  const cached = getCachedMermaidSvg(code, theme);
  if (cached !== undefined) return cached;

  const mod = await loadMermaid();
  const mermaid = mod.default;
  if (lastInitializedTheme !== theme) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: theme === "dark" ? "dark" : theme === "sepia" ? "neutral" : "default",
    });
    lastInitializedTheme = theme;
  }
  const id = `emde-mmd-${Math.random().toString(36).slice(2, 9)}`;
  const sandbox = getMermaidSandbox();
  const { svg } = sandbox
    ? await mermaid.render(id, code, sandbox)
    : await mermaid.render(id, code);
  const key = makeMermaidCacheKey(code, theme);
  if (sharedMermaidCache.size >= MAX_MERMAID_CACHE) {
    const oldest = sharedMermaidCache.keys().next().value;
    if (oldest !== undefined) sharedMermaidCache.delete(oldest);
  }
  sharedMermaidCache.set(key, svg);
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
