import React, { Suspense } from "react";
import { Code2, Layers, SlidersHorizontal, Waypoints } from "lucide-react";

const AnnotationInspectorPane = React.lazy(() =>
  import("./AnnotationInspectorPane").then((m) => ({ default: m.AnnotationInspectorPane }))
);
const EdaInspectorPane = React.lazy(() =>
  import("./EdaInspectorPane").then((m) => ({ default: m.EdaInspectorPane }))
);
const HexInspectorPane = React.lazy(() =>
  import("./HexInspectorPane").then((m) => ({ default: m.HexInspectorPane }))
);
const PdfInspectorPane = React.lazy(() =>
  import("./PdfInspectorPane").then((m) => ({ default: m.PdfInspectorPane }))
);
const SvdInspectorPane = React.lazy(() =>
  import("./SvdInspectorPane").then((m) => ({ default: m.SvdInspectorPane }))
);
import type {
  AbiSpec,
  ContextMenuEntry,
  F8HighlightEntry,
  InspectorSelection,
  MacroEvalResult,
  ProofreadIssue,
  StructLayout,
  SymbolLocation,
  ThemeMode,
  ViewMode,
} from "@/types/emde";
import type { OpenLightboxFn } from "@/layout/ImageLightbox";
import type { FindReferences, ReferenceHit, ReferenceResults } from "@/services/references";
import type { ContextHistoryState, RightPanelTab } from "./types";

export interface InspectorShellProps {
  open: boolean;
  width: number;
  isExpandedWidth: boolean;
  docKey: string;
  activeDocPath?: string | null;
  theme: ThemeMode;
  viewMode: ViewMode;
  f8Highlights: F8HighlightEntry[];
  activeTab: RightPanelTab;
  selection: InspectorSelection;
}

export interface InspectorWorkbenchData {
  proofreadIssues: ProofreadIssue[];
  references: ReferenceResults | null;
  contextHistory: ContextHistoryState;
  structLayouts: StructLayout[];
  structSourceLabel?: string;
  focusedStructTarget?: { structName: string; fieldName?: string } | null;
  activeAbi: AbiSpec;
}

export interface InspectorCallbacks {
  onToggleExpandWidth: () => void;
  onChangeTab: (tab: RightPanelTab) => void;
  onChangeAbi: (abi: AbiSpec) => void;
  onOpenLightbox?: OpenLightboxFn;
  onOpenLink?: (href: string) => void;
  onInsertPdfExcerpt?: (markdownSrc: string, alt: string) => void;
  onInsertEdaEmbed?: (markdownSrc: string, alt: string) => void;
  onInsertMarkdownLink?: (label: string, href: string) => void;
  onInsertMarkdownBlock?: (markdown: string, toastLabel?: string) => void;
  onToggleF8Term: (term: string, clearOnly: boolean) => void;
  onClearAllF8: () => void;
  onFindReferences: FindReferences;
  onOpenReference: (hit: ReferenceHit) => void;
  onTrackSymbol: (
    symbolName: string,
    contextCode?: string,
    origin?: { anchorSrc?: string; line?: number; col?: number }
  ) => void;
  onOpenSymbolContext: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
  onContextBack: () => void;
  onContextForward: () => void;
  onContextJumpIndex: (idx: number) => void;
  onCloseContextIndex: (idx: number) => void;
  onClearContext: () => void;
  onRefreshProofread: () => void;
  onJumpIssueLine: (line: number) => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuEntry[]) => void;
  onClose: () => void;
}

export interface WorkbenchTabDescriptor {
  id: RightPanelTab;
  label: string;
  renderIcon: () => React.ReactNode;
  isAvailable: (state: {
    hasContext: boolean;
    hasStruct: boolean;
    hasReferences: boolean;
    hasSelectionInspector?: boolean;
  }) => boolean;
}

export const WORKBENCH_TAB_REGISTRY: readonly WorkbenchTabDescriptor[] = [
  {
    id: "inspector",
    label: "属性",
    renderIcon: () => <SlidersHorizontal size={13} />,
    isAvailable: (s) => Boolean(s.hasSelectionInspector),
  },
  {
    id: "context",
    label: "源码上下文",
    renderIcon: () => <Code2 size={13} />,
    isAvailable: (s) => s.hasContext,
  },
  {
    id: "struct",
    label: "结构体布局",
    renderIcon: () => <Layers size={13} />,
    isAvailable: (s) => s.hasStruct,
  },
  {
    id: "references",
    label: "引用",
    renderIcon: () => <Waypoints size={13} />,
    isAvailable: (s) => s.hasReferences,
  },
];

export interface SelectionInspectorRenderContext {
  shell: InspectorShellProps;
  callbacks: InspectorCallbacks;
}

export interface SelectionInspectorEntry<
  K extends InspectorSelection["kind"] = InspectorSelection["kind"],
> {
  kind: K;
  title: string;
  render: (
    sel: Extract<InspectorSelection, { kind: K }>,
    ctx: SelectionInspectorRenderContext
  ) => React.ReactNode;
}

const selectionInspectorMap = new Map<
  InspectorSelection["kind"],
  SelectionInspectorEntry<never>
>();

export function registerSelectionInspector<K extends InspectorSelection["kind"]>(
  entry: SelectionInspectorEntry<K>
): void {
  selectionInspectorMap.set(entry.kind, entry as unknown as SelectionInspectorEntry<never>);
}

export function getSelectionInspector<K extends InspectorSelection["kind"]>(
  kind: K
): SelectionInspectorEntry<K> | null {
  return (
    (selectionInspectorMap.get(kind) as unknown as SelectionInspectorEntry<K> | undefined) ?? null
  );
}

registerSelectionInspector({
  kind: "diagram",
  title: "侧车源码",
  render: (sel) => (
    <div className="emde-prop-group">
      <div className="emde-prop-section no-top">
        <div className="emde-prop-kv-card">
          <div className="emde-prop-kv-path" title={sel.emdeFile}>
            {sel.emdeFile}
          </div>
        </div>
      </div>
    </div>
  ),
});

registerSelectionInspector({
  kind: "hex",
  title: "字节流解析",
  render: (sel) => (
    <Suspense fallback={null}>
      <HexInspectorPane
        label={sel.label}
        byteLength={sel.byteLength}
        structName={sel.structName}
        analysis={sel.analysis}
        selectionOffset={sel.selectionOffset}
        selectionLength={sel.selectionLength}
        selectionInfo={sel.selectionInfo}
        overrides={sel.overrides}
        onPreviewOverrides={sel.onPreviewOverrides}
        onWriteHeader={sel.onWriteHeader}
      />
    </Suspense>
  ),
});

registerSelectionInspector({
  kind: "svd",
  title: "寄存器详情",
  render: (sel) => (
    <Suspense fallback={null}>
      <SvdInspectorPane
        peripheral={sel.peripheral}
        register={sel.register}
        address={sel.address}
        resetValue={sel.resetValue}
        hit={sel.hit}
        chips={sel.chips}
        peripherals={sel.peripherals}
        onSelectRegister={sel.onSelectRegister}
        onSelectChip={sel.onSelectChip}
        onMountSvd={sel.onMountSvd}
      />
    </Suspense>
  ),
});

registerSelectionInspector({
  kind: "annotation",
  title: "图注侧车",
  render: (sel) => (
    <Suspense fallback={null}>
      <AnnotationInspectorPane
        annFile={sel.annFile}
        layerCount={sel.layerCount}
        loaded={sel.loaded}
        selectedItemId={sel.selectedItemId}
        onSelectItem={sel.onSelectItem}
        onUpdateDoc={sel.onUpdateDoc}
        onOpenStudio={sel.onOpenStudio}
        onOpenLinkSymbol={sel.onOpenLinkSymbol}
        onOpenLinkReg={sel.onOpenLinkReg}
      />
    </Suspense>
  ),
});

registerSelectionInspector({
  kind: "pdf",
  title: "PDF 手册",
  render: (sel, ctx) => (
    <Suspense fallback={null}>
      <PdfInspectorPane
        src={sel.src}
        docPath={sel.docPath}
        activeDocPath={ctx.shell.activeDocPath ?? null}
        isExpandedWidth={ctx.shell.isExpandedWidth}
        onToggleExpandWidth={ctx.callbacks.onToggleExpandWidth}
        title={sel.title}
        page={sel.page}
        rect={sel.rect}
        onUpdateCrop={sel.onUpdateCrop}
        onInsertExcerpt={ctx.callbacks.onInsertPdfExcerpt}
        onInsertPageLink={ctx.callbacks.onInsertMarkdownLink}
      />
    </Suspense>
  ),
});

registerSelectionInspector({
  kind: "eda",
  title: "原理图网表",
  render: (sel, ctx) => (
    <Suspense fallback={null}>
      <EdaInspectorPane
        designator={sel.designator}
        netName={sel.netName}
        projectHint={sel.projectHint}
        activeDocPath={ctx.shell.activeDocPath ?? null}
        isExpandedWidth={ctx.shell.isExpandedWidth}
        onToggleExpandWidth={ctx.callbacks.onToggleExpandWidth}
        onHighlightInViewer={sel.onHighlightInViewer}
        onTrackSymbol={sel.onTrackSymbol}
        onFindReferences={sel.onFindReferences}
        onInsertEdaEmbed={ctx.callbacks.onInsertEdaEmbed}
        onInsertPinTable={ctx.callbacks.onInsertMarkdownBlock}
      />
    </Suspense>
  ),
});

export type ResolvedInspectorView =
  | { mode: "proofread"; title: string; visibleTabs: readonly WorkbenchTabDescriptor[] }
  | {
      mode: "tab";
      tab: RightPanelTab;
      title: string;
      visibleTabs: readonly WorkbenchTabDescriptor[];
    }
  | {
      mode: "selection";
      kind: InspectorSelection["kind"];
      title: string;
      visibleTabs: readonly WorkbenchTabDescriptor[];
    }
  | { mode: "empty"; title: string; visibleTabs: readonly WorkbenchTabDescriptor[] };

/**
 * Pure inspector view resolver decoupling header titles, tab bar visibility, and body pane
 * routing from JSX ternary pyramids.
 */
export function resolveInspectorView(params: {
  viewMode: ViewMode;
  activeTab: RightPanelTab;
  hasContext: boolean;
  hasStruct: boolean;
  hasReferences: boolean;
  proofreadCount: number;
  selection: InspectorSelection;
}): ResolvedInspectorView {
  const {
    viewMode,
    activeTab,
    hasContext,
    hasStruct,
    hasReferences,
    proofreadCount,
    selection,
  } = params;

  if (viewMode === "proofread") {
    return {
      mode: "proofread",
      title: `校对${proofreadCount > 0 ? ` · ${proofreadCount}` : ""}`,
      visibleTabs: [],
    };
  }

  const selEntry = getSelectionInspector(selection.kind);
  const avail = {
    hasContext,
    hasStruct,
    hasReferences,
    hasSelectionInspector: Boolean(selEntry),
  };
  const visibleTabs = WORKBENCH_TAB_REGISTRY.filter((t) => t.isAvailable(avail));

  if (activeTab === "inspector" && selEntry) {
    return {
      mode: "selection",
      kind: selection.kind,
      title: selEntry.title,
      visibleTabs,
    };
  }

  // Explicit workbench tab resolution priority:
  // 1. References when requested or sole workbench tab
  // 2. Struct layout when requested & available
  // 3. Context window when available
  // 4. Struct layout fallback
  let activeWorkbench: RightPanelTab | null = null;
  if (hasReferences && (activeTab === "references" || (!hasContext && !hasStruct))) {
    activeWorkbench = "references";
  } else if (activeTab === "struct" && hasStruct) {
    activeWorkbench = "struct";
  } else if (hasContext) {
    activeWorkbench = "context";
  } else if (hasStruct) {
    activeWorkbench = "struct";
  }

  if (activeWorkbench) {
    const desc = WORKBENCH_TAB_REGISTRY.find((t) => t.id === activeWorkbench)!;
    return {
      mode: "tab",
      tab: activeWorkbench,
      title: desc.label,
      visibleTabs,
    };
  }

  if (selEntry) {
    return {
      mode: "selection",
      kind: selection.kind,
      title: selEntry.title,
      visibleTabs,
    };
  }

  return {
    mode: "empty",
    title: "工程分屏",
    visibleTabs,
  };
}
