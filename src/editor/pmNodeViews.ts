import { closeHistory } from "prosemirror-history";
import type { Node as PMNode } from "prosemirror-model";
import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet, type NodeViewConstructor } from "prosemirror-view";
import type { FindReferences } from "@/services/references";
import type {
  ContextMenuEntry,
  F8HighlightEntry,
  InspectorSelection,
  MacroEvalResult,
  SymbolLocation,
  ThemeMode,
  ViewMode,
} from "@/types/emde";
import { CodeBlockNodeView } from "@/codeblock/CodeBlockNodeView";
import { bridge } from "@/services/bridge";
import {
  getMediaDarkOverride,
  makeMediaAdaptKey,
  resolveImageDarkMode,
  resolveImageThemeVisibility,
  subscribeMediaDarkAdapt,
} from "@/utils/darkMediaAdapt";
import {
  getEffectiveThemeImageState,
  probeImageThemeVariants,
  registerThemeImageController,
  setNativeDarkVariantFlag,
  type ResolvedThemeImagePair,
} from "@/utils/themeImageVariants";
import { AnnotationEmbedNodeView } from "@/viewers/AnnotationEmbedNodeView";
import { DiagramEmbedNodeView } from "@/viewers/DiagramEmbedNodeView";
import { EdaEmbedNodeView } from "@/viewers/EdaEmbedNodeView";
import { PdfCropEmbedNodeView } from "@/viewers/PdfCropEmbedNodeView";
import type { AnnotationStudioRequest } from "@/layout/AnnotationStudioModal";
import type { LightboxSvgDiagram } from "@/layout/ImageLightbox";
import { MathNodeView } from "@/viewers/MathNodeView";
import { FrontmatterNodeView, HtmlCommentNodeView } from "@/viewers/MetadataNodeView";
import { parseImageFragment } from "./markdownRoundtrip";
import { emdeSchema } from "./schema";

export interface EmdeNodeViewDeps {
  readOnly: boolean;
  getDocKey: () => string;
  getViewMode: () => ViewMode;
  getTheme: () => ThemeMode;
  getF8Highlights: () => F8HighlightEntry[];
  onInspectSourceAnchor: (raw: string) => void;
  onFindReferences: FindReferences;
  onToggleF8Term: (term: string, clearOnly: boolean) => void;
  onClearAllF8: () => void;
  onSelectInspector: (sel: InspectorSelection) => void;
  onExtractDiagram: (
    pos: number,
    lang: "html" | "svg",
    code: string,
    pngBase64: string | null
  ) => Promise<void>;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuEntry[]) => void;
  onOpenLightboxImage?: (src: string, alt: string) => void;
  onOpenAsciiDiagram?: (code: string, title?: string) => void;
  onOpenSvgDiagram?: (diagram: LightboxSvgDiagram) => void;
  onOpenSymbolContext?: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
  onOpenStructLayout?: (sel: InspectorSelection) => void;
  onOpenAnnotationStudio?: (req: AnnotationStudioRequest) => void;
  onTrackSymbol?: (symbolName: string) => void;
  onInspectSvdReg?: (regQuery: string) => void;
  onAnchorSynced?: (label: string) => void;
}

const themeImageBlockPluginKey = new PluginKey<DecorationSet>("emdeThemeImageBlock");

function buildThemeImageBlockDecorations(doc: PMNode): DecorationSet {
  const decos: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "paragraph") {
      return node.type.name !== "code_block" && !node.isLeaf;
    }
    let onlyKind: "dark" | "light" | null = null;
    let imageCount = 0;
    let hasOtherContent = false;
    node.forEach((child) => {
      if (hasOtherContent) return;
      if (child.type.name === "image") {
        const vis = resolveImageThemeVisibility(String(child.attrs.src || ""));
        if (vis !== "dark-only" && vis !== "light-only") {
          hasOtherContent = true;
          return;
        }
        const kind = vis === "dark-only" ? "dark" : "light";
        if (onlyKind !== null && onlyKind !== kind) {
          hasOtherContent = true;
          return;
        }
        onlyKind = kind;
        imageCount += 1;
      } else if (child.isText) {
        if ((child.text || "").trim().length > 0) {
          hasOtherContent = true;
        }
      } else if (child.type.name !== "hard_break") {
        hasOtherContent = true;
      }
    });
    if (!hasOtherContent && imageCount > 0 && onlyKind !== null) {
      decos.push(Decoration.node(pos, pos + node.nodeSize, { "data-theme-only-block": onlyKind }));
    }
    return false;
  });
  return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty;
}

/**
 * Decorates paragraphs whose ONLY non-whitespace content is `#gh-dark-mode-only` or
 * `#gh-light-mode-only` image(s) so CSS collapses standalone opposite-theme paragraphs
 * cleanly without ever affecting paragraphs that contain surrounding prose text.
 */
export function createThemeImageBlockPlugin(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: themeImageBlockPluginKey,
    state: {
      init(_config, state) {
        return buildThemeImageBlockDecorations(state.doc);
      },
      apply(tr, prev) {
        return tr.docChanged ? buildThemeImageBlockDecorations(tr.doc) : prev;
      },
    },
    props: {
      decorations(state) {
        return themeImageBlockPluginKey.getState(state) ?? DecorationSet.empty;
      },
    },
  });
}

export function createEmdeNodeViews(deps: EmdeNodeViewDeps): Record<string, NodeViewConstructor> {
  return {
    frontmatter: (node, v, getPos) => new FrontmatterNodeView(node, v, getPos),
    html_comment: (node, v, getPos) =>
      new HtmlCommentNodeView(node, v, getPos, (raw) => deps.onInspectSourceAnchor(raw)),
    code_block: (node, v, getPos) =>
      new CodeBlockNodeView(node, v, getPos, {
        readOnly: deps.readOnly,
        getDocKey: deps.getDocKey,
        onFindReferences: (query) => deps.onFindReferences(query),
        getViewMode: deps.getViewMode,
        getTheme: deps.getTheme,
        getF8Highlights: deps.getF8Highlights,
        onToggleF8Term: (term, clearOnly) => deps.onToggleF8Term(term, clearOnly),
        onClearAllF8: () => deps.onClearAllF8(),
        onSelectInspector: (sel) => deps.onSelectInspector(sel),
        onExtractDiagram: (pos, lang, code, png) => deps.onExtractDiagram(pos, lang, code, png),
        onOpenContextMenu: (x, y, items) => deps.onOpenContextMenu(x, y, items),
        onOpenAsciiDiagram: deps.onOpenAsciiDiagram,
        onOpenSvgDiagram: deps.onOpenSvgDiagram,
        onOpenSymbolContext: (loc, macro) => deps.onOpenSymbolContext?.(loc, macro),
        onOpenStructLayout: (sel) => deps.onOpenStructLayout?.(sel),
        onAnchorSynced: (label) => deps.onAnchorSynced?.(label),
      }),
    math_block: (node, v, getPos) => new MathNodeView(node, v, getPos, true),
    math_inline: (node, v, getPos) => new MathNodeView(node, v, getPos, false),
    image: (node) => {
      const img = document.createElement("img");
      img.className = "emde-inline-image";
      img.draggable = false;
      img.loading = "lazy";
      img.decoding = "async";
      let currentRaw = "";
      let currentBaseSrc = "";
      let currentResolved = "";
      let currentAdaptKey = "";
      let currentPair: ResolvedThemeImagePair | null = null;
      let probeSeq = 0;
      let destroyed = false;

      const syncVisualState = (theme: ThemeMode, printing: boolean) => {
        const visibility = resolveImageThemeVisibility(currentRaw);
        if (visibility === "dark-only") {
          img.setAttribute("data-theme-only", "dark");
        } else if (visibility === "light-only") {
          img.setAttribute("data-theme-only", "light");
        } else {
          img.removeAttribute("data-theme-only");
        }

        const hasPairedDark = Boolean(currentPair?.hasNativeDark);
        let activeBase = currentBaseSrc;
        let usingNativeDark = visibility === "dark-only";
        if (hasPairedDark && currentPair) {
          if (theme === "dark" && !printing) {
            activeBase = currentPair.darkSrc ?? currentPair.lightSrc;
            usingNativeDark = true;
          } else {
            activeBase = currentPair.lightSrc;
            usingNativeDark = false;
          }
        }

        const nextResolved = bridge.resolveAssetUrl(deps.getDocKey(), activeBase);
        if (nextResolved !== currentResolved) {
          currentResolved = nextResolved;
          img.src = nextResolved;
        }
        setNativeDarkVariantFlag(currentAdaptKey, usingNativeDark);
        if (usingNativeDark) {
          img.setAttribute("data-dark-native", "true");
        } else {
          img.removeAttribute("data-dark-native");
        }

        const mode = resolveImageDarkMode(
          currentRaw,
          currentResolved,
          getMediaDarkOverride(currentAdaptKey),
          usingNativeDark
        );
        img.setAttribute("data-dark-adapt", mode);
      };

      const runVariantProbe = () => {
        const seq = ++probeSeq;
        const rawSnapshot = currentRaw;
        const docKey = deps.getDocKey();
        void probeImageThemeVariants(docKey, rawSnapshot).then((pair) => {
          if (destroyed || seq !== probeSeq || rawSnapshot !== currentRaw) return;
          currentPair = pair;
          const env = getEffectiveThemeImageState();
          syncVisualState(env.theme, env.printing);
        });
      };

      const apply = (n: PMNode) => {
        const prevAdaptKey = currentAdaptKey;
        currentRaw = String(n.attrs.src || "");
        const route = parseImageFragment(currentRaw);
        currentBaseSrc = route.baseSrc;
        currentAdaptKey = makeMediaAdaptKey(deps.getDocKey(), `img:${currentRaw}`);
        if (prevAdaptKey && prevAdaptKey !== currentAdaptKey) {
          setNativeDarkVariantFlag(prevAdaptKey, false);
        }
        currentPair = null;
        img.setAttribute("data-raw-src", currentRaw);
        img.setAttribute("data-adapt-key", currentAdaptKey);
        img.setAttribute("data-emde-fragment-kind", route.kind);
        if (route.kind === "annotation") {
          img.setAttribute("data-emde-ann", route.annFile);
        } else {
          img.removeAttribute("data-emde-ann");
        }
        img.alt = String(n.attrs.alt || "");
        if (n.attrs.title) img.title = String(n.attrs.title);
        else img.removeAttribute("title");
        const env = getEffectiveThemeImageState();
        syncVisualState(env.theme, env.printing);
        runVariantProbe();
      };

      apply(node);
      const unsubAdapt = subscribeMediaDarkAdapt((key) => {
        if (key === currentAdaptKey) {
          const env = getEffectiveThemeImageState();
          syncVisualState(env.theme, env.printing);
        }
      });
      const unsubTheme = registerThemeImageController({
        onEnvironmentChange: (theme, printing) => syncVisualState(theme, printing),
        onCacheInvalidated: () => runVariantProbe(),
        prepareLightForPrint: async () => {
          if (!currentPair?.hasNativeDark) return;
          syncVisualState("light", true);
          if (typeof img.decode === "function") {
            await img.decode().catch(() => undefined);
          }
        },
      });
      return {
        dom: img,
        update(next) {
          if (next.type !== node.type) return false;
          const prevRaw = img.getAttribute("data-raw-src") || "";
          const nextRaw = String(next.attrs.src || "");
          const nextAlt = String(next.attrs.alt || "");
          const nextTitle = next.attrs.title ? String(next.attrs.title) : "";
          if (prevRaw !== nextRaw || img.alt !== nextAlt || img.title !== nextTitle) {
            apply(next);
          }
          return true;
        },
        selectNode() {
          img.draggable = false;
          img.classList.add("ProseMirror-selectednode");
        },
        deselectNode() {
          img.draggable = false;
          img.classList.remove("ProseMirror-selectednode");
        },
        destroy() {
          destroyed = true;
          probeSeq += 1;
          unsubAdapt();
          unsubTheme();
        },
      };
    },
    diagram_embed: (node, v, getPos) => {
      const route = parseImageFragment(String(node.attrs.src || ""));
      if (route.kind === "annotation") {
        return new AnnotationEmbedNodeView(node, v, getPos, {
          getCurrentDocPath: deps.getDocKey,
          getTheme: deps.getTheme,
          onSelectInspector: (sel) => deps.onSelectInspector(sel),
          onOpenAnnotationStudio: deps.onOpenAnnotationStudio,
          onTrackSymbol: deps.onTrackSymbol,
          onInspectSvdReg: deps.onInspectSvdReg,
          onOpenContextMenu: (x, y, items) => deps.onOpenContextMenu(x, y, items),
        });
      }
      if (route.kind === "pdf_crop") {
        return new PdfCropEmbedNodeView(node, v, getPos, {
          getCurrentDocPath: deps.getDocKey,
          getTheme: deps.getTheme,
          onSelectInspector: (sel) => deps.onSelectInspector(sel),
          onOpenLightboxImage: deps.onOpenLightboxImage,
          onOpenSvgDiagram: deps.onOpenSvgDiagram,
          onOpenContextMenu: (x, y, items) => deps.onOpenContextMenu(x, y, items),
        });
      }
      if (route.kind === "eda") {
        return new EdaEmbedNodeView(node, v, getPos, {
          getCurrentDocPath: deps.getDocKey,
          getTheme: deps.getTheme,
          onSelectInspector: (sel) => deps.onSelectInspector(sel),
          onOpenLightboxImage: deps.onOpenLightboxImage,
          onTrackSymbol: deps.onTrackSymbol,
          onFindReferences: (q) => deps.onFindReferences(q),
          onOpenContextMenu: (x, y, items) => deps.onOpenContextMenu(x, y, items),
        });
      }
      return new DiagramEmbedNodeView(node, v, getPos, {
        getCurrentDocPath: deps.getDocKey,
        getTheme: deps.getTheme,
        onSelectInspector: (sel) => deps.onSelectInspector(sel),
        onOpenContextMenu: (x, y, items) => deps.onOpenContextMenu(x, y, items),
        onRestoreInline: (pos, htmlSource) => {
          const target = v.state.doc.nodeAt(pos);
          if (!target || target.type !== emdeSchema.nodes.diagram_embed) return;
          const codeNode = emdeSchema.nodes.code_block.create(
            { language: "html", info: "html live", fence: "```", live: true },
            htmlSource ? [emdeSchema.text(htmlSource)] : []
          );
          const tr = closeHistory(v.state.tr.replaceWith(pos, pos + target.nodeSize, codeNode));
          v.dispatch(tr);
        },
      });
    },
  };
}
