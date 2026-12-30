import type { ContextMenuAction, InspectorSelection, ThemeMode } from "@/types/emde";
import type { MediaDarkOverride, SandboxDarkMode } from "@/utils/darkMediaAdapt";
import { mountHtmlSandboxPreview } from "./htmlSandboxPreview";
import {
  getCachedMermaidDiagram,
  getCachedMermaidSvg,
  mountMermaidSvgInto,
  renderMermaidDiagram,
  type RenderedMermaidDiagram,
} from "./mermaidPreview";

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
  getDocPath?: () => string | null;
  getPeerCode?: () => string;
  getPos?: () => number | undefined;
  onReplaceCode?: (nextCode: string) => void;
  onSelectInspector?: (sel: InspectorSelection) => void;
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
  /** Optional zero-teardown theme update hook for CSS-token / prop-driven viewers (avoids re-running IPC). */
  onThemeChange?: (theme: ThemeMode) => void;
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
  iconKind: "mermaid" | "html" | "hex" | "reg" | "wavedrom" | "memmap" | "calc";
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
  /**
   * When true, unmounts the viewer to a height-matched skeleton when scrolled far off-screen
   * (used strictly for heavy WebView2 sandboxed iframes; lightweight native React viewers stay
   * mounted once loaded so off-screen scrolling never oscillates height or re-runs IPC).
   */
  teardownOffscreen?: boolean;
  supportsExtract?: boolean;
  supportsDarkAdapt?: boolean;
  /** When true, the viewer handles showing `previewContainer` after async render (avoids blank flash). */
  defersVisibilitySwap?: boolean;
  hasWarmCache?: (code: string, theme: ThemeMode) => boolean;
  mountViewer: (ctx: InteractiveViewerContext) => MountedInteractiveViewer;
  inspectorPayload?: (
    base: Extract<InspectorSelection, { kind: "code" }>
  ) => InspectorSelection | null;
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
    let disposeMounted: (() => void) | null = null;
    const mountDiagram = (
      diagram: RenderedMermaidDiagram | null,
      errorText: string | undefined,
      fromHeight: number
    ) => {
      disposeMounted?.();
      disposeMounted = mountMermaidSvgInto({
        previewContainer: ctx.previewContainer,
        cmContainer: ctx.cmContainer,
        bodyEl: ctx.bodyEl,
        diagram,
        errorText,
        animate: ctx.animate,
        fromHeight,
        onDoubleClickToSource: ctx.onDoubleClickToSource,
      });
    };

    const cached = getCachedMermaidDiagram(ctx.code, ctx.theme);
    if (cached !== undefined) {
      mountDiagram(cached, undefined, ctx.fromHeight);
      return {
        handlesVisibilitySwap: true,
        destroy: () => {
          cancelled = true;
          disposeMounted?.();
          disposeMounted = null;
        },
      };
    }

    if (!ctx.animate) {
      ctx.cmContainer.style.display = "none";
      ctx.previewContainer.style.display = "block";
    }

    void (async () => {
      try {
        const diagram = await renderMermaidDiagram(ctx.code, ctx.theme);
        if (cancelled || !ctx.isStillActive()) return;
        const liveFromHeight = ctx.animate ? ctx.bodyEl.getBoundingClientRect().height : 0;
        mountDiagram(diagram, undefined, liveFromHeight);
      } catch (err) {
        if (cancelled || !ctx.isStillActive()) return;
        const liveFromHeight = ctx.animate ? ctx.bodyEl.getBoundingClientRect().height : 0;
        mountDiagram(null, String(err), liveFromHeight);
      }
    })();

    return {
      handlesVisibilitySwap: true,
      destroy: () => {
        cancelled = true;
        disposeMounted?.();
        disposeMounted = null;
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

/**
 * Wraps a heavy hardware interactive codeblock plugin so its React/Canvas/SVG viewer bundle
 * is dynamically `import()`ed only when a document actually renders that block type, keeping
 * cold-boot `index.js` lean while preserving synchronous metadata for slash/insert/lang menus.
 */
function createLazyCodeBlockPlugin(
  meta: Omit<InteractiveCodeBlockSpec, "mountViewer">,
  loader: () => Promise<InteractiveCodeBlockSpec>
): InteractiveCodeBlockSpec {
  let loadedSpec: InteractiveCodeBlockSpec | null = null;
  let loadPromise: Promise<InteractiveCodeBlockSpec> | null = null;
  const ensureLoaded = (): Promise<InteractiveCodeBlockSpec> => {
    if (loadedSpec) return Promise.resolve(loadedSpec);
    if (!loadPromise) {
      loadPromise = loader().then((spec) => {
        loadedSpec = spec;
        return spec;
      });
    }
    return loadPromise;
  };

  return {
    ...meta,
    defersVisibilitySwap: true,
    mountViewer(ctx) {
      if (loadedSpec) {
        const mounted = loadedSpec.mountViewer(ctx);
        if (!mounted.handlesVisibilitySwap && !loadedSpec.defersVisibilitySwap) {
          ctx.cmContainer.style.display = "none";
          ctx.previewContainer.style.display = "block";
        }
        return mounted;
      }

      let cancelled = false;
      let inner: MountedInteractiveViewer | null = null;
      let latestTheme: ThemeMode = ctx.theme;
      let latestInViewport: boolean = ctx.inViewport;

      void ensureLoaded()
        .then((spec) => {
          if (cancelled || !ctx.isStillActive()) return;
          const mounted = spec.mountViewer({
            ...ctx,
            theme: latestTheme,
            inViewport: latestInViewport,
          });
          if (cancelled || !ctx.isStillActive()) {
            mounted.destroy();
            return;
          }
          inner = mounted;
          if (!mounted.handlesVisibilitySwap && !spec.defersVisibilitySwap) {
            ctx.cmContainer.style.display = "none";
            ctx.previewContainer.style.display = "block";
          }
        })
        .catch(() => {
          // leave editor visible on dynamic chunk failure
        });

      return {
        handlesVisibilitySwap: true,
        deactivate() {
          inner?.deactivate?.();
        },
        onViewportChange(inViewport) {
          latestInViewport = inViewport;
          inner?.onViewportChange?.(inViewport);
        },
        onThemeChange(theme) {
          latestTheme = theme;
          inner?.onThemeChange?.(theme);
        },
        destroy() {
          cancelled = true;
          inner?.destroy();
          inner = null;
        },
      };
    },
  };
}

const lazyHexPlugin = createLazyCodeBlockPlugin(
  {
    id: "hex",
    languages: ["hex", "hexdump"],
    defaultPreview: ({ hasContent }) => hasContent,
    usesScrollPassthrough: true,
    supportsExtract: false,
    supportsDarkAdapt: false,
    inspectorPayload: () => null,
    slashItem: {
      id: "hex",
      label: "二进制报文 / Hex 视图",
      keywords: ["hex", "hexdump", "packet", "binary", "crc", "baowen"],
      hint: "hex",
      iconKind: "hex",
    },
    insertItem: {
      kind: "hex",
      label: "二进制报文块 (hex)",
    },
    langPresets: [{ info: "hex" }, { info: "hexdump" }],
    defaultTemplate: {
      language: "hex",
      info: "hex",
      live: false,
      code: "# fields: u16be head; u8 len; u8 payload[len]; u16le crc;\n# verify: crc16-modbus range=0..-2 target=-2..\nAA 55 04 11 22 33 44 E2 9A",
    },
  },
  () => import("./hexPlugin").then((m) => m.hexPlugin)
);

const lazyHexDiffPlugin = createLazyCodeBlockPlugin(
  {
    id: "hexdiff",
    languages: ["hexdiff"],
    defaultPreview: ({ hasContent }) => hasContent,
    usesScrollPassthrough: true,
    supportsExtract: false,
    supportsDarkAdapt: false,
    slashItem: {
      id: "hexdiff",
      label: "字节流对比 (hexdiff)",
      keywords: ["hexdiff", "diff", "binary", "ihex", "db"],
      hint: "hexdiff",
      iconKind: "hex",
    },
    insertItem: {
      kind: "hexdiff",
      label: "字节流对比块 (hexdiff)",
    },
    langPresets: [{ info: "hexdiff" }],
    defaultTemplate: {
      language: "hexdiff",
      info: "hexdiff",
      live: false,
      code: "AA 55 01 02 03 04 05 06\n---\nAA 55 FF 01 02 03 04 05 06",
    },
  },
  () => import("./hexPlugin").then((m) => m.hexDiffPlugin)
);

const lazyRegPlugin = createLazyCodeBlockPlugin(
  {
    id: "reg",
    languages: ["reg", "register"],
    defaultPreview: ({ hasContent }) => hasContent,
    usesScrollPassthrough: false,
    supportsExtract: false,
    supportsDarkAdapt: false,
    slashItem: {
      id: "reg",
      label: "寄存器位域视图 (reg)",
      keywords: ["reg", "svd", "register", "jcq", "bit"],
      hint: "reg",
      iconKind: "reg",
    },
    insertItem: {
      kind: "reg",
      label: "寄存器位域块 (reg)",
    },
    langPresets: [{ info: "reg", aliases: ["register"] }],
    defaultTemplate: {
      language: "reg",
      info: "reg",
      live: false,
      code: "# svd: auto\nUSART1->CR1 = 0x0000200C",
    },
  },
  () => import("./regPlugin").then((m) => m.regPlugin)
);

const lazyRegDiffPlugin = createLazyCodeBlockPlugin(
  {
    id: "regdiff",
    languages: ["regdiff"],
    defaultPreview: ({ hasContent }) => hasContent,
    usesScrollPassthrough: false,
    supportsExtract: false,
    supportsDarkAdapt: false,
    slashItem: {
      id: "regdiff",
      label: "寄存器预期/实测对比 (regdiff)",
      keywords: ["regdiff", "svd", "diff", "register", "jcqdb"],
      hint: "regdiff",
      iconKind: "reg",
    },
    insertItem: {
      kind: "regdiff",
      label: "寄存器对比块 (regdiff)",
    },
    langPresets: [{ info: "regdiff" }],
    defaultTemplate: {
      language: "regdiff",
      info: "regdiff",
      live: false,
      code: "# svd: auto\nUSART1->CR1\nexpect: 0x0000200C\nactual: 0x0000000C",
    },
  },
  () => import("./regPlugin").then((m) => m.regDiffPlugin)
);

const lazyWaveDromPlugin = createLazyCodeBlockPlugin(
  {
    id: "wavedrom",
    languages: ["wavedrom", "wavejson"],
    defaultPreview: ({ hasContent }) => hasContent,
    usesScrollPassthrough: false,
    supportsExtract: false,
    supportsDarkAdapt: false,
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
  },
  () => import("./wavedromPlugin").then((m) => m.wavedromPlugin)
);

const lazyMemMapPlugin = createLazyCodeBlockPlugin(
  {
    id: "memmap",
    languages: ["memmap"],
    defaultPreview: ({ hasContent }) => hasContent,
    usesScrollPassthrough: false,
    supportsExtract: false,
    supportsDarkAdapt: false,
    slashItem: {
      id: "memmap",
      label: "内存分区图 (Flash / RAM)",
      keywords: ["memmap", "memory", "flash", "ram", "partition", "neicun", "fenqu"],
      hint: "memmap",
      iconKind: "memmap",
    },
    insertItem: {
      kind: "memmap",
      label: "Flash / RAM 内存分区图",
    },
    langPresets: [{ info: "memmap" }],
    defaultTemplate: {
      language: "memmap",
      info: "memmap",
      live: false,
      code: `bank: Flash
origin: 0x08000000
total: 512K
regions:
  - { name: "Bootloader", offset: 0x00000, size: 32K, used: 24K, access: "RX" }
  - { name: "App_A",      offset: 0x08000, size: 224K, used: 184K, access: "RX" }
  - { name: "App_B",      offset: 0x40000, size: 224K, access: "RX" }
  - { name: "Param",      offset: 0x78000, size: 32K, access: "RW" }`,
    },
  },
  () => import("./memmapPlugin").then((m) => m.memmapPlugin)
);

const lazyCalcPlugin = createLazyCodeBlockPlugin(
  {
    id: "calc",
    languages: ["calc"],
    defaultPreview: ({ hasContent }) => hasContent,
    usesScrollPassthrough: false,
    supportsExtract: false,
    supportsDarkAdapt: false,
    slashItem: {
      id: "calc",
      label: "工程参数计算块 (PWM / 滤波 / 断言)",
      keywords: ["calc", "formula", "pwm", "filter", "jisuan", "gongshi"],
      hint: "calc",
      iconKind: "calc",
    },
    insertItem: {
      kind: "calc",
      label: "工程参数计算块 (calc)",
    },
    langPresets: [{ info: "calc" }],
    defaultTemplate: {
      language: "calc",
      info: "calc",
      live: false,
      code: `# title: TIM1 中心对齐 PWM 与 RC 滤波计算
f_clk = 168MHz
psc = 0        # @range(0, 15, 1) 预分频
arr = 4199     # @range(100, 10000, 1) 自动重装载值
f_pwm = f_clk / (2 * (psc + 1) * (arr + 1)) # @unit(Hz)
assert f_pwm == 20kHz +/- 0.5%`,
    },
  },
  () => import("./calcPlugin").then((m) => m.calcPlugin)
);

registerCodeBlockPlugin(mermaidPlugin);
registerCodeBlockPlugin(htmlSandboxPlugin);
registerCodeBlockPlugin(lazyHexPlugin);
registerCodeBlockPlugin(lazyHexDiffPlugin);
registerCodeBlockPlugin(lazyRegPlugin);
registerCodeBlockPlugin(lazyRegDiffPlugin);
registerCodeBlockPlugin(lazyWaveDromPlugin);
registerCodeBlockPlugin(lazyMemMapPlugin);
registerCodeBlockPlugin(lazyCalcPlugin);
