import type { ContextMenuAction, InspectorSelection, ThemeMode } from "@/types/emde";
import type { MediaDarkOverride, SandboxDarkMode } from "@/utils/darkMediaAdapt";
import { mountHtmlSandboxPreview } from "./htmlSandboxPreview";
import { getCachedMermaidSvg, mountMermaidSvgInto, renderMermaidToSvg } from "./mermaidPreview";

export interface InteractiveViewerContext {
  code: string;
  language: string;
  info: string;
  live: boolean;
  theme: ThemeMode;
  isReadOnly: boolean;
  previewContainer: HTMLElement;
  cmContainer: HTMLElement;
  bodyEl: HTMLElement;
  cspBadge: HTMLSpanElement;
  escBtn: HTMLButtonElement | null;
  darkAdaptBtn: HTMLButtonElement | null;
  inViewport: boolean;
  lastHeight: number;
  animate: boolean;
  fromHeight: number;
  darkOverride?: MediaDarkOverride;
  onHeightChange: (h: number) => void;
  onNotifyInspector: () => void;
  onDoubleClickToSource: () => void;
  isStillActive: () => boolean;
}

export interface MountedInteractiveViewer {
  darkAdapt?: SandboxDarkMode;
  autoDarkCandidate?: boolean;
  /** True when the viewer itself handles swapping `cmContainer`/`previewContainer` visibility (e.g. zero-flicker Mermaid). */
  handlesVisibilitySwap?: boolean;
  deactivate?: () => void;
  onViewportChange?: (inViewport: boolean) => void;
  destroy: () => void;
}

export interface PluginToolbarActionSpec {
  id: string;
  label: string;
  title?: string;
  accent?: boolean;
  run: () => void;
}

export interface PluginSlashItemSpec {
  id: string;
  label: string;
  keywords: string[];
  hint: string;
  iconKind: "mermaid" | "html" | "hex" | "reg" | "wavedrom";
}

export interface PluginInsertItemSpec {
  kind: "mermaid" | "html_sandbox" | (string & {});
  label: string;
  dividerBefore?: boolean;
}

export interface PluginLanguagePresetSpec {
  info: string;
  aliases?: string[];
}

export interface PluginBlockTemplate {
  language: string;
  info: string;
  live: boolean;
  code: string;
}

export interface InteractiveCodeBlockSpec {
  id: string;
  languages: readonly string[];
  defaultPreview: (ctx: {
    language: string;
    info: string;
    live: boolean;
    hasContent: boolean;
  }) => boolean;
  usesScrollPassthrough: boolean;
  supportsExtract?: boolean;
  supportsDarkAdapt?: boolean;
  /** When true, the viewer handles showing `previewContainer` after async render (avoids blank flash). */
  defersVisibilitySwap?: boolean;
  hasWarmCache?: (code: string, theme: ThemeMode) => boolean;
  mountViewer: (ctx: InteractiveViewerContext) => MountedInteractiveViewer;
  inspectorPayload?: (
    base: Extract<InspectorSelection, { kind: "code" }>
  ) => InspectorSelection;
  getToolbarActions?: (ctx: {
    isReadOnly: boolean;
    showingPreview: boolean;
  }) => PluginToolbarActionSpec[];
  getContextMenuItems?: (ctx: {
    isReadOnly: boolean;
    showingPreview: boolean;
  }) => ContextMenuAction[];
  slashItem?: PluginSlashItemSpec;
  insertItem?: PluginInsertItemSpec;
  langPresets: readonly PluginLanguagePresetSpec[];
  defaultTemplate: PluginBlockTemplate;
}

const orderedPlugins: InteractiveCodeBlockSpec[] = [];
const pluginById = new Map<string, InteractiveCodeBlockSpec>();
const pluginByLang = new Map<string, InteractiveCodeBlockSpec>();

/**
 * Registers (or replaces by `id`) a declarative interactive code block plugin.
 * Single source of truth for `CodeBlockNodeView`, `CodeBlockPreviewController`,
 * `SlashMenu`, `langPicker`, `pmCommands`, and `contextMenuBuilder`.
 */
export function registerCodeBlockPlugin(spec: InteractiveCodeBlockSpec): void {
  const existing = pluginById.get(spec.id);
  if (existing) {
    for (const lang of existing.languages) {
      if (pluginByLang.get(lang.toLowerCase()) === existing) {
        pluginByLang.delete(lang.toLowerCase());
      }
    }
    const idx = orderedPlugins.indexOf(existing);
    if (idx >= 0) orderedPlugins.splice(idx, 1, spec);
  } else {
    orderedPlugins.push(spec);
  }
  pluginById.set(spec.id, spec);
  for (const lang of spec.languages) {
    pluginByLang.set(lang.toLowerCase(), spec);
  }
}

export function unregisterCodeBlockPlugin(id: string): boolean {
  const existing = pluginById.get(id);
  if (!existing) return false;
  pluginById.delete(id);
  const idx = orderedPlugins.indexOf(existing);
  if (idx >= 0) orderedPlugins.splice(idx, 1);
  for (const lang of existing.languages) {
    if (pluginByLang.get(lang.toLowerCase()) === existing) {
      pluginByLang.delete(lang.toLowerCase());
    }
  }
  return true;
}

export function getCodeBlockPlugin(language: string): InteractiveCodeBlockSpec | null {
  if (!language) return null;
  return pluginByLang.get(language.trim().toLowerCase()) ?? null;
}

export function listCodeBlockPlugins(): readonly InteractiveCodeBlockSpec[] {
  return orderedPlugins;
}

export function getPluginSlashItems(): PluginSlashItemSpec[] {
  const items: PluginSlashItemSpec[] = [];
  for (const p of orderedPlugins) {
    if (p.slashItem) items.push(p.slashItem);
  }
  return items;
}

export function getPluginInsertItems(): PluginInsertItemSpec[] {
  const items: PluginInsertItemSpec[] = [];
  for (const p of orderedPlugins) {
    if (p.insertItem) items.push(p.insertItem);
  }
  return items;
}

export function getPluginLangPresets(): PluginLanguagePresetSpec[] {
  const out: PluginLanguagePresetSpec[] = [];
  for (const p of orderedPlugins) {
    for (const preset of p.langPresets) out.push(preset);
  }
  return out;
}

export function getPluginTemplateBySlashId(slashId: string): PluginBlockTemplate | null {
  const match = orderedPlugins.find((p) => p.slashItem?.id === slashId);
  return match ? match.defaultTemplate : null;
}

export function getPluginTemplateByInsertKind(kind: string): PluginBlockTemplate | null {
  const match = orderedPlugins.find((p) => p.insertItem?.kind === kind);
  return match ? match.defaultTemplate : null;
}

/* ==================== Built-in Interactive Plugins ==================== */

const mermaidPlugin: InteractiveCodeBlockSpec = {
  id: "mermaid",
  languages: ["mermaid", "mmd"],
  defaultPreview: ({ hasContent }) => hasContent,
  usesScrollPassthrough: false,
  supportsExtract: false,
  supportsDarkAdapt: false,
  defersVisibilitySwap: true,
  hasWarmCache: (code, theme) => getCachedMermaidSvg(code, theme) !== undefined,
  mountViewer(ctx) {
    let cancelled = false;
    const mountSvg = (svgHtml: string, isError: boolean, fromHeight: number) => {
      mountMermaidSvgInto({
        previewContainer: ctx.previewContainer,
        cmContainer: ctx.cmContainer,
        bodyEl: ctx.bodyEl,
        svgHtml,
        isError,
        animate: ctx.animate,
        fromHeight,
        onDoubleClickToSource: ctx.onDoubleClickToSource,
      });
    };

    const cached = getCachedMermaidSvg(ctx.code, ctx.theme);
    if (cached !== undefined) {
      mountSvg(cached, false, ctx.fromHeight);
      return {
        handlesVisibilitySwap: true,
        destroy: () => {
          cancelled = true;
        },
      };
    }

    if (!ctx.animate) {
      ctx.cmContainer.style.display = "none";
      ctx.previewContainer.style.display = "block";
    }

    void (async () => {
      try {
        const svg = await renderMermaidToSvg(ctx.code, ctx.theme);
        if (cancelled || !ctx.isStillActive()) return;
        const liveFromHeight = ctx.animate ? ctx.bodyEl.getBoundingClientRect().height : 0;
        mountSvg(svg, false, liveFromHeight);
      } catch (err) {
        if (cancelled || !ctx.isStillActive()) return;
        const liveFromHeight = ctx.animate ? ctx.bodyEl.getBoundingClientRect().height : 0;
        mountSvg(String(err), true, liveFromHeight);
      }
    })();

    return {
      handlesVisibilitySwap: true,
      destroy: () => {
        cancelled = true;
      },
    };
  },
  slashItem: {
    id: "mermaid",
    label: "Mermaid 流程图",
    keywords: ["mermaid", "flow", "diagram", "lct"],
    hint: "mermaid",
    iconKind: "mermaid",
  },
  insertItem: {
    kind: "mermaid",
    label: "Mermaid 图表",
    dividerBefore: true,
  },
  langPresets: [{ info: "mermaid", aliases: ["mmd"] }],
  defaultTemplate: {
    language: "mermaid",
    info: "mermaid",
    live: false,
    code: "flowchart LR\n  A[开始] --> B[处理] --> C[完成]",
  },
};

const htmlSandboxPlugin: InteractiveCodeBlockSpec = {
  id: "html-sandbox",
  languages: ["html", "svg"],
  defaultPreview: ({ live, hasContent }) => hasContent && live,
  usesScrollPassthrough: true,
  supportsExtract: true,
  supportsDarkAdapt: true,
  mountViewer(ctx) {
    ctx.previewContainer.innerHTML = "";
    const lang: "html" | "svg" = ctx.language === "svg" ? "svg" : "html";
    const handle = mountHtmlSandboxPreview({
      code: ctx.code,
      lang,
      theme: ctx.theme,
      darkOverride: ctx.darkOverride,
      previewContainer: ctx.previewContainer,
      cspBadge: ctx.cspBadge,
      escBtn: ctx.escBtn,
      initialHeight: ctx.lastHeight,
      onHeightChange: ctx.onHeightChange,
      onNotifyInspector: ctx.onNotifyInspector,
      onDoubleClickToSource: ctx.onDoubleClickToSource,
    });
    return {
      darkAdapt: handle.darkAdapt,
      autoDarkCandidate: handle.autoDarkCandidate,
      deactivate: () => handle.deactivate(),
      destroy: () => handle.destroy(),
    };
  },
  slashItem: {
    id: "html",
    label: "交互 HTML 沙盒",
    keywords: ["html", "live", "sandbox", "sh"],
    hint: "html live",
    iconKind: "html",
  },
  insertItem: {
    kind: "html_sandbox",
    label: "HTML 交互沙箱",
  },
  langPresets: [
    { info: "html" },
    { info: "html live" },
    { info: "svg" },
    { info: "svg live" },
  ],
  defaultTemplate: {
    language: "html",
    info: "html live",
    live: true,
    code: '<!doctype html><html><body style="margin:0;padding:12px;font-family:sans-serif;background:var(--emde-bg);color:var(--emde-fg)"><div>交互卡片</div></body></html>',
  },
};

registerCodeBlockPlugin(mermaidPlugin);
registerCodeBlockPlugin(htmlSandboxPlugin);
