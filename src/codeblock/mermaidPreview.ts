import type { MermaidConfig } from "mermaid";
import type { ThemeMode } from "@/types/emde";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";

type MermaidModule = typeof import("mermaid");
type ElkLayoutsModule = typeof import("@mermaid-js/layout-elk");

export interface RenderedMermaidDiagram {
  svg: string;
  width: number;
  height: number;
}

export interface MermaidDisplaySize {
  width: number;
  height: number;
  scale: number;
  scrollable: boolean;
}

export const MERMAID_MIN_READABLE_SCALE = 0.78;
const MERMAID_UI_FONT_FAMILY =
  '"Segoe UI Variable Text", "HarmonyOS Sans SC", "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
const MERMAID_NODE_MAX_WIDTH = 164;
const MAX_MERMAID_CACHE = 64;

let mermaidLoader: Promise<MermaidModule["default"]> | null = null;
let lastInitializedKey: string | null = null;
let mermaidSandboxEl: HTMLDivElement | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
const sharedMermaidCache = new Map<string, RenderedMermaidDiagram>();

function makeMermaidCacheKey(code: string, theme: ThemeMode): string {
  return `${theme}\0${code}`;
}

export function getCachedMermaidDiagram(
  code: string,
  theme: ThemeMode
): RenderedMermaidDiagram | undefined {
  const key = makeMermaidCacheKey(code, theme);
  const hit = sharedMermaidCache.get(key);
  if (hit !== undefined) {
    sharedMermaidCache.delete(key);
    sharedMermaidCache.set(key, hit);
  }
  return hit;
}

export function getCachedMermaidSvg(code: string, theme: ThemeMode): string | undefined {
  return getCachedMermaidDiagram(code, theme)?.svg;
}

export function computeMermaidDisplaySize(
  natW: number,
  natH: number,
  availW: number,
  minScale = MERMAID_MIN_READABLE_SCALE
): MermaidDisplaySize {
  const safeW = Number.isFinite(natW) && natW > 0 ? natW : 600;
  const safeH = Number.isFinite(natH) && natH > 0 ? natH : 240;
  const safeAvail = Number.isFinite(availW) && availW > 0 ? availW : safeW;

  if (safeW <= safeAvail) {
    return {
      width: Math.round(safeW),
      height: Math.round(safeH),
      scale: 1,
      scrollable: false,
    };
  }

  const fitScale = safeAvail / safeW;
  const scale = Math.max(minScale, fitScale);
  const width = Math.round(safeW * scale);
  const height = Math.round(safeH * scale);
  return {
    width,
    height,
    scale,
    scrollable: width > safeAvail + 2,
  };
}

interface MermaidPalette {
  darkMode: boolean;
  canvasBg: string;
  nodeBg: string;
  nodeText: string;
  nodeBorder: string;
  secondaryBg: string;
  secondaryText: string;
  secondaryBorder: string;
  clusterBg: string;
  clusterBorder: string;
  clusterText: string;
  lineColor: string;
  arrowColor: string;
  startDot: string;
  labelText: string;
}

function getMermaidPalette(theme: ThemeMode): MermaidPalette {
  if (theme === "dark") {
    return {
      darkMode: true,
      canvasBg: "#151517",
      nodeBg: "#26262b",
      nodeText: "#f5f5f7",
      nodeBorder: "#52525b",
      secondaryBg: "#1f1f24",
      secondaryText: "#e5e5ea",
      secondaryBorder: "#3a3a40",
      clusterBg: "#1b1b1f",
      clusterBorder: "#34343b",
      clusterText: "#a1a1aa",
      lineColor: "#7c7c85",
      arrowColor: "#9898a2",
      startDot: "#e4e4e7",
      labelText: "#a1a1aa",
    };
  }
  if (theme === "sepia") {
    return {
      darkMode: false,
      canvasBg: "#f7f5eb",
      nodeBg: "#fffcf0",
      nodeText: "#100f0f",
      nodeBorder: "#c8c5b8",
      secondaryBg: "#f2f0e5",
      secondaryText: "#100f0f",
      secondaryBorder: "#d2cfc3",
      clusterBg: "#f2f0e5",
      clusterBorder: "#d8d5c9",
      clusterText: "#575653",
      lineColor: "#7c7970",
      arrowColor: "#5f5d56",
      startDot: "#3d3b36",
      labelText: "#6f6e69",
    };
  }
  return {
    darkMode: false,
    canvasBg: "#ffffff",
    nodeBg: "#f5f5f7",
    nodeText: "#1d1d1f",
    nodeBorder: "#c7c7cc",
    secondaryBg: "#f9f9fb",
    secondaryText: "#1d1d1f",
    secondaryBorder: "#d2d2d7",
    clusterBg: "#fafafc",
    clusterBorder: "#dedee4",
    clusterText: "#6e6e73",
    lineColor: "#86868b",
    arrowColor: "#6e6e73",
    startDot: "#3a3a3c",
    labelText: "#636366",
  };
}

export function buildMermaidConfig(
  theme: ThemeMode,
  layout: "elk" | "dagre" = "elk"
): MermaidConfig {
  const p = getMermaidPalette(theme);
  return {
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    layout,
    markdownAutoWrap: true,
    elk: {
      mergeEdges: false,
      nodePlacementStrategy: "NETWORK_SIMPLEX",
      cycleBreakingStrategy: "DEPTH_FIRST",
    },
    flowchart: {
      htmlLabels: true,
      curve: "linear",
      padding: 12,
      nodeSpacing: 30,
      rankSpacing: 34,
      wrappingWidth: MERMAID_NODE_MAX_WIDTH,
    },
    state: {
      padding: 15,
      dividerMargin: 10,
    },
    themeVariables: {
      darkMode: p.darkMode,
      background: p.canvasBg,
      fontFamily: MERMAID_UI_FONT_FAMILY,
      fontSize: "13px",
      primaryColor: p.nodeBg,
      primaryTextColor: p.nodeText,
      primaryBorderColor: p.nodeBorder,
      secondaryColor: p.secondaryBg,
      secondaryTextColor: p.secondaryText,
      secondaryBorderColor: p.secondaryBorder,
      tertiaryColor: p.clusterBg,
      tertiaryTextColor: p.clusterText,
      tertiaryBorderColor: p.clusterBorder,
      lineColor: p.lineColor,
      textColor: p.nodeText,
      edgeLabelBackground: p.canvasBg,
      clusterBkg: p.clusterBg,
      clusterBorder: p.clusterBorder,
      nodeBorder: p.nodeBorder,
      mainBkg: p.nodeBg,
      labelBackground: p.canvasBg,
      transitionColor: p.lineColor,
      transitionLabelColor: p.labelText,
      stateLabelColor: p.nodeText,
      specialStateColor: p.startDot,
      actorBkg: p.nodeBg,
      actorBorder: p.nodeBorder,
      actorTextColor: p.nodeText,
      actorLineColor: p.lineColor,
      signalColor: p.lineColor,
      signalTextColor: p.nodeText,
      labelBoxBkgColor: p.nodeBg,
      labelBoxBorderColor: p.nodeBorder,
      noteBkgColor: p.secondaryBg,
      noteBorderColor: p.secondaryBorder,
      noteTextColor: p.nodeText,
    },
    themeCSS: `
      .node rect, .node polygon, .node path, .statediagram-state rect.basic { rx: 8px; ry: 8px; stroke-width: 1.35px; }
      .node foreignObject, .cluster-label foreignObject, .statediagram-state foreignObject, .edgeLabel foreignObject { overflow: visible !important; }
      .node .label foreignObject > div { display: inline-block !important; width: max-content !important; max-width: ${MERMAID_NODE_MAX_WIDTH}px !important; white-space: normal !important; overflow-wrap: break-word !important; text-align: center !important; overflow: visible !important; }
      .nodeLabel, .nodeLabel p { font-family: ${MERMAID_UI_FONT_FAMILY} !important; font-size: 13px !important; line-height: 1.45 !important; letter-spacing: 0 !important; margin: 0 !important; }
      .statediagram-state .nodeLabel, .statediagram-state .state-title { font-family: ${MERMAID_UI_FONT_FAMILY} !important; font-weight: 600 !important; font-size: 13px !important; line-height: 1.45 !important; letter-spacing: 0 !important; margin: 0 !important; }
      .cluster rect { rx: 10px; ry: 10px; stroke-width: 1px; }
      .edgeLabel, .edgeLabel .labelBkg, .edgeLabel rect, .edgeLabel p { opacity: 1 !important; }
      .edgeLabel .labelBkg { background-color: ${p.canvasBg} !important; border: none !important; padding: 0 4px; width: max-content !important; max-width: 280px !important; }
      .edgeLabel rect { fill: ${p.canvasBg} !important; stroke: none !important; }
      .edgeLabel p { margin: 0 !important; padding: 1px 6px !important; background-color: ${p.canvasBg} !important; color: ${p.labelText} !important; font-family: ${MERMAID_UI_FONT_FAMILY} !important; font-size: 12px !important; font-weight: 400 !important; line-height: 1.4 !important; letter-spacing: 0 !important; border: none !important; }
      .edgePath .path, .transition { stroke: ${p.lineColor} !important; stroke-width: 1.35px !important; }
      marker path { fill: ${p.arrowColor} !important; stroke: ${p.arrowColor} !important; }
      circle.state-start { fill: ${p.startDot} !important; stroke: ${p.startDot} !important; }
    `,
  };
}

function getMermaidSandbox(): HTMLDivElement | undefined {
  if (typeof document === "undefined") return undefined;
  if (!mermaidSandboxEl || !mermaidSandboxEl.isConnected) {
    const el = document.createElement("div");
    el.setAttribute("aria-hidden", "true");
    el.style.cssText = [
      "position:fixed",
      "left:-99999px",
      "top:0",
      "width:1200px",
      "visibility:hidden",
      "pointer-events:none",
      "contain:layout style",
      `font-family:${MERMAID_UI_FONT_FAMILY}`,
      "font-size:13px",
      "line-height:1.45",
      "letter-spacing:0",
    ].join(";");
    document.body.appendChild(el);
    mermaidSandboxEl = el;
  }
  return mermaidSandboxEl;
}

function loadMermaid(): Promise<MermaidModule["default"]> {
  if (!mermaidLoader) {
    mermaidLoader = Promise.all([
      import("mermaid"),
      import("@mermaid-js/layout-elk") as Promise<ElkLayoutsModule>,
    ]).then(([mmdMod, elkMod]) => {
      const mermaid = mmdMod.default;
      mermaid.registerLayoutLoaders(elkMod.default);
      return mermaid;
    });
  }
  return mermaidLoader;
}

function parseViewBoxDimensions(svgEl: Element): { width: number; height: number } {
  const vb = svgEl.getAttribute("viewBox");
  if (vb) {
    const parts = vb
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const attrW = parseFloat(svgEl.getAttribute("width") || "0");
  const attrH = parseFloat(svgEl.getAttribute("height") || "0");
  return {
    width: attrW > 0 ? attrW : 600,
    height: attrH > 0 ? attrH : 240,
  };
}

function sanitizeSvgTree(root: Element): void {
  root.querySelectorAll("script").forEach((el) => el.remove());
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const el = stack.pop();
    if (!el) continue;
    for (let i = el.attributes.length - 1; i >= 0; i--) {
      const attr = el.attributes[i];
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
      } else if (
        (name === "href" || name === "xlink:href") &&
        (val.startsWith("javascript:") || val.startsWith("data:text/html"))
      ) {
        el.removeAttribute(attr.name);
      }
    }
    for (let i = 0; i < el.children.length; i++) {
      stack.push(el.children[i]);
    }
  }
}

function parseRawSvgElement(rawSvg: string): Element | null {
  if (typeof DOMParser === "undefined") return null;
  // Mermaid emits HTML5-serialized SVG containing <foreignObject> HTML nodes such as unclosed <br>.
  // Parsing as "text/html" uses the HTML5 foreign-content parser (SVG namespace + HTML inside
  // foreignObject) in an inert document without choking on HTML void tags like <br>.
  const htmlDoc = new DOMParser().parseFromString(rawSvg, "text/html");
  const svgEl = htmlDoc.body.querySelector("svg");
  if (svgEl) return svgEl;

  // Fallback for standalone XML SVG payloads
  const xmlDoc = new DOMParser().parseFromString(rawSvg, "image/svg+xml");
  const root = xmlDoc.documentElement;
  if (root && root.tagName.toLowerCase() === "svg") return root;
  return null;
}

export function normalizeMermaidSvg(rawSvg: string): RenderedMermaidDiagram {
  if (typeof DOMParser === "undefined") {
    const vbMatch = rawSvg.match(/viewBox="([^"]+)"/);
    let width = 600;
    let height = 240;
    if (vbMatch) {
      const parts = vbMatch[1].trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        width = parts[2];
        height = parts[3];
      }
    }
    return { svg: rawSvg, width, height };
  }

  const svgEl = parseRawSvgElement(rawSvg);
  if (!svgEl) {
    return { svg: rawSvg, width: 600, height: 240 };
  }

  sanitizeSvgTree(svgEl);

  // Guarantee edge labels always paint cleanly above orthogonal edge paths
  svgEl.querySelectorAll("g.edgeLabels").forEach((labelsGroup) => {
    const parent = labelsGroup.parentNode;
    if (parent && parent.lastChild !== labelsGroup) {
      parent.appendChild(labelsGroup);
    }
  });

  // Prevent HTML node/edge labels from clipping trailing CJK/Latin glyphs at foreignObject bounds
  svgEl.querySelectorAll("foreignObject").forEach((fo) => {
    fo.setAttribute("overflow", "visible");
  });

  const { width, height } = parseViewBoxDimensions(svgEl);
  const rawStyle = svgEl.getAttribute("style");
  if (rawStyle) {
    const nextStyle = rawStyle.replace(/max-width\s*:\s*[^;]+;?/gi, "").trim();
    if (nextStyle) svgEl.setAttribute("style", nextStyle);
    else svgEl.removeAttribute("style");
  }
  svgEl.setAttribute("width", String(Math.round(width)));
  svgEl.setAttribute("height", String(Math.round(height)));

  const serialized =
    typeof XMLSerializer !== "undefined"
      ? new XMLSerializer().serializeToString(svgEl)
      : svgEl.outerHTML;
  return { svg: serialized, width, height };
}

export function parseSvgElementSafe(svgMarkup: string): SVGSVGElement | null {
  if (typeof document === "undefined") return null;
  const svgEl = parseRawSvgElement(svgMarkup);
  if (!svgEl) return null;
  sanitizeSvgTree(svgEl);
  return document.importNode(svgEl, true) as unknown as SVGSVGElement;
}

async function renderSerialized(code: string, theme: ThemeMode): Promise<RenderedMermaidDiagram> {
  const cached = getCachedMermaidDiagram(code, theme);
  if (cached !== undefined) return cached;

  const mermaid = await loadMermaid();
  const sandbox = getMermaidSandbox();

  const runWithLayout = async (layout: "elk" | "dagre"): Promise<RenderedMermaidDiagram> => {
    const initKey = `${theme}:${layout}`;
    if (lastInitializedKey !== initKey) {
      mermaid.initialize(buildMermaidConfig(theme, layout));
      lastInitializedKey = initKey;
    }
    const id = `emde-mmd-${Math.random().toString(36).slice(2, 9)}`;
    const { svg } = sandbox
      ? await mermaid.render(id, code, sandbox)
      : await mermaid.render(id, code);
    return normalizeMermaidSvg(svg);
  };

  let rendered: RenderedMermaidDiagram;
  try {
    rendered = await runWithLayout("elk");
  } catch (elkErr) {
    // Fallback cleanly to dagre only if ELK itself fails on an exotic syntax
    try {
      rendered = await runWithLayout("dagre");
    } catch {
      throw elkErr;
    }
  }

  const key = makeMermaidCacheKey(code, theme);
  if (sharedMermaidCache.size >= MAX_MERMAID_CACHE) {
    const oldest = sharedMermaidCache.keys().next().value;
    if (oldest !== undefined) sharedMermaidCache.delete(oldest);
  }
  sharedMermaidCache.set(key, rendered);
  return rendered;
}

export function renderMermaidDiagram(
  code: string,
  theme: ThemeMode
): Promise<RenderedMermaidDiagram> {
  const cached = getCachedMermaidDiagram(code, theme);
  if (cached !== undefined) return Promise.resolve(cached);

  const task = renderQueue.then(
    () => renderSerialized(code, theme),
    () => renderSerialized(code, theme)
  );
  renderQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

export async function renderMermaidToSvg(code: string, theme: ThemeMode): Promise<string> {
  const diagram = await renderMermaidDiagram(code, theme);
  return diagram.svg;
}

export interface MountMermaidSvgOptions {
  previewContainer: HTMLElement;
  cmContainer: HTMLElement;
  bodyEl: HTMLElement;
  diagram: RenderedMermaidDiagram | null;
  errorText?: string;
  animate: boolean;
  fromHeight: number;
  onDoubleClickToSource: () => void;
}

export function mountMermaidSvgInto(opts: MountMermaidSvgOptions): () => void {
  const container = document.createElement("div");
  container.className = "emde-mermaid-box";

  const cleanups: Array<() => void> = [];
  let suppressNextDblClick = false;

  const onDblClick = (e: MouseEvent) => {
    if (suppressNextDblClick) {
      suppressNextDblClick = false;
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    opts.onDoubleClickToSource();
  };
  container.addEventListener("dblclick", onDblClick);
  cleanups.push(() => container.removeEventListener("dblclick", onDblClick));

  if (opts.errorText !== undefined || !opts.diagram) {
    const errDiv = document.createElement("div");
    errDiv.className = "emde-mermaid-err";
    errDiv.textContent = opts.errorText ?? "Mermaid 渲染失败";
    container.appendChild(errDiv);
  } else {
    const { diagram } = opts;
    const viewport = document.createElement("div");
    viewport.className = "emde-mermaid-viewport";

    const canvas = document.createElement("div");
    canvas.className = "emde-mermaid-canvas";

    const svgEl = parseSvgElementSafe(diagram.svg);
    if (svgEl) {
      canvas.appendChild(svgEl);
    }
    viewport.appendChild(canvas);
    container.appendChild(viewport);

    const fadeLeft = document.createElement("div");
    fadeLeft.className = "emde-mermaid-fade emde-mermaid-fade-left";
    fadeLeft.setAttribute("aria-hidden", "true");
    container.appendChild(fadeLeft);

    const fadeRight = document.createElement("div");
    fadeRight.className = "emde-mermaid-fade emde-mermaid-fade-right";
    fadeRight.setAttribute("aria-hidden", "true");
    container.appendChild(fadeRight);

    const syncFades = () => {
      const maxScroll = viewport.scrollWidth - viewport.clientWidth;
      const isScrollable = maxScroll > 2;
      container.classList.toggle("is-scrollable", isScrollable);
      container.classList.toggle("has-fade-left", isScrollable && viewport.scrollLeft > 4);
      container.classList.toggle(
        "has-fade-right",
        isScrollable && viewport.scrollLeft < maxScroll - 4
      );
    };

    const syncSize = () => {
      if (!svgEl) return;
      const innerWidth = viewport.clientWidth > 40 ? viewport.clientWidth - 36 : 740;
      const sized = computeMermaidDisplaySize(diagram.width, diagram.height, innerWidth);
      svgEl.setAttribute("width", String(sized.width));
      svgEl.setAttribute("height", String(sized.height));
      container.classList.toggle("is-scrollable", sized.scrollable);
      syncFades();
    };

    // Horizontal drag-to-pan for wide diagrams (zero interference with text click / dblclick)
    let dragState: { pointerId: number; startX: number; startScroll: number; moved: boolean } | null =
      null;

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || !container.classList.contains("is-scrollable")) return;
      dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startScroll: viewport.scrollLeft,
        moved: false,
      };
      viewport.setPointerCapture(e.pointerId);
      container.classList.add("is-dragging");
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      const dx = e.clientX - dragState.startX;
      if (!dragState.moved && Math.abs(dx) >= 4) {
        dragState.moved = true;
      }
      if (dragState.moved) {
        viewport.scrollLeft = dragState.startScroll - dx;
        syncFades();
      }
    };

    const finishDrag = (e: PointerEvent) => {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      if (viewport.hasPointerCapture(e.pointerId)) {
        viewport.releasePointerCapture(e.pointerId);
      }
      if (dragState.moved) {
        suppressNextDblClick = true;
      }
      dragState = null;
      container.classList.remove("is-dragging");
    };

    viewport.addEventListener("scroll", syncFades, { passive: true });
    viewport.addEventListener("pointerdown", onPointerDown);
    viewport.addEventListener("pointermove", onPointerMove);
    viewport.addEventListener("pointerup", finishDrag);
    viewport.addEventListener("pointercancel", finishDrag);
    cleanups.push(() => {
      viewport.removeEventListener("scroll", syncFades);
      viewport.removeEventListener("pointerdown", onPointerDown);
      viewport.removeEventListener("pointermove", onPointerMove);
      viewport.removeEventListener("pointerup", finishDrag);
      viewport.removeEventListener("pointercancel", finishDrag);
    });

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => syncSize());
      ro.observe(viewport);
      cleanups.push(() => ro.disconnect());
    }

    opts.previewContainer.textContent = "";
    opts.previewContainer.appendChild(container);
    opts.cmContainer.style.display = "none";
    opts.previewContainer.style.display = "block";
    syncSize();

    if (opts.animate && opts.fromHeight > 0) {
      animateHeightTransition(opts.bodyEl, opts.fromHeight);
      replayViewFadeIn(opts.previewContainer);
    }

    return () => {
      for (const fn of cleanups) fn();
    };
  }

  opts.previewContainer.textContent = "";
  opts.previewContainer.appendChild(container);
  opts.cmContainer.style.display = "none";
  opts.previewContainer.style.display = "block";

  if (opts.animate && opts.fromHeight > 0) {
    animateHeightTransition(opts.bodyEl, opts.fromHeight);
    replayViewFadeIn(opts.previewContainer);
  }

  return () => {
    for (const fn of cleanups) fn();
  };
}
