import { syntaxRequests, projectRequests } from "./codeRequests";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { CloseRequestedEvent, Window as TauriWindow } from "@tauri-apps/api/window";
import type { DragDropEvent } from "@tauri-apps/api/webview";
import type { ReferenceHit, ReferenceQuery } from "./references";
import type {
  AbiSpec,
  AgentRuleTarget,
  AgentRuleWriteResult,
  AnchorCheckResult,
  AnnotationDocument,
  CalcBlockResult,
  CalcOverrideValue,
  ClangdStatus,
  CodeSemanticsResult,
  CreatedAnnotationSidecar,
  EdaComponentHit,
  EdaNetHit,
  EdaProjectOverview,
  EdaProjectSummary,
  EdaSearchHit,
  ExportHtmlResult,
  ExtractedDiagram,
  F8HighlightEntry,
  FenceHighlightRequest,
  FoldRange,
  HexAnalysisOverrides,
  HexAnalysisResult,
  HexDiffResult,
  HexSelectionInspection,
  HighlightSpan,
  HistoryEntry,
  InputMethodState,
  LaunchTarget,
  LoadedAnnotationSidecar,
  MemMapResult,
  ProjectCompileInfo,
  ProofreadIssue,
  RegBlockResult,
  RegDiffResult,
  SavedAsset,
  SvdChipSummary,
  SvdLookupHit,
  SvdPeripheralSummary,
  SvdRegisterSearchHit,
  SymbolLocation,
  SymbolLookupResult,
  SymbolSummary,
  TextDiffResult,
  ThemeMode,
  TreeNode,
  WindowsIntegrationStatus,
  WorkspaceDiscovery,
  WorkspaceFsEvent,
} from "@/types/emde";
import { isAbsolutePath, resolveRelativePath } from "@/utils/path";

export type DesktopWindowHandle = TauriWindow;
export type DesktopCloseEvent = CloseRequestedEvent;
export type DesktopDragDropEvent = DragDropEvent;

export interface WorkspaceBundle {
  discovery: WorkspaceDiscovery;
  tree: TreeNode[];
  files: Record<string, string>;
}

export type WorkspaceBundleResponse =
  | ({ status: "loaded" } & WorkspaceBundle)
  | { status: "skippedPendingLaunch" };

export interface CodeSyntaxResult {
  spans: HighlightSpan[];
  folds: FoldRange[];
}

export interface BinarySourceInfo {
  handle: string;
  size: number;
  relPath: string;
}

interface TauriInternalsShape {
  metadata?: {
    currentWindow?: { label?: string };
    currentWebview?: { label?: string };
  };
}

function tauriInternals(): TauriInternalsShape | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsShape }).__TAURI_INTERNALS__;
}

/** True when Tauri IPC is attached (always true in desktop runtime & E2E harness; false in jsdom unit tests). */
export function hasNativeIpc(): boolean {
  return typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);
}

function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(cmd, args);
}

export const bridge = {
  hasNativeIpc,

  async getNativeWindow(): Promise<TauriWindow | null> {
    if (!tauriInternals()?.metadata?.currentWindow?.label) return null;
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      return getCurrentWindow();
    } catch {
      return null;
    }
  },

  async onWindowCloseRequested(
    handler: (event: CloseRequestedEvent, win: TauriWindow) => void | Promise<void>
  ): Promise<() => void> {
    const win = await this.getNativeWindow();
    if (!win) return () => {};
    return win.onCloseRequested((ev) => handler(ev, win));
  },

  async onWindowDragDrop(handler: (payload: DragDropEvent) => void): Promise<() => void> {
    const meta = tauriInternals()?.metadata;
    if (!meta?.currentWindow?.label || !meta?.currentWebview?.label) return () => {};
    try {
      const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      return await getCurrentWebviewWindow().onDragDropEvent((ev) => handler(ev.payload));
    } catch {
      return () => {};
    }
  },

  async openWorkspaceDialog(): Promise<string | null> {
    if (hasNativeIpc()) {
      return invokeTauri<string | null>("pick_workspace_dialog");
    }
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({ directory: true, multiple: false, title: "打开工作区目录" });
    return typeof selected === "string" ? selected : null;
  },

  async openImageDialog(): Promise<string | null> {
    if (hasNativeIpc()) {
      return invokeTauri<string | null>("pick_image_file_dialog");
    }
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      directory: false,
      multiple: false,
      title: "选择要插入的图片",
      filters: [
        {
          name: "图片文件",
          extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"],
        },
      ],
    });
    return typeof selected === "string" ? selected : null;
  },

  async openSvdDialog(): Promise<string | null> {
    if (hasNativeIpc()) {
      return invokeTauri<string | null>("pick_svd_file_dialog");
    }
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      directory: false,
      multiple: false,
      title: "选择 CMSIS-SVD 芯片定义文件",
      filters: [{ name: "CMSIS-SVD", extensions: ["svd", "xml"] }],
    });
    return typeof selected === "string" ? selected : null;
  },

  async saveHtmlDialog(defaultName = "document.html"): Promise<string | null> {
    if (hasNativeIpc()) {
      return invokeTauri<string | null>("pick_save_html_dialog", { defaultName });
    }
    const { save } = await import("@tauri-apps/plugin-dialog");
    const selected = await save({
      title: "导出单文件交互式 HTML",
      defaultPath: defaultName,
      filters: [{ name: "HTML 文档", extensions: ["html", "htm"] }],
    });
    return typeof selected === "string" ? selected : null;
  },

  async openFileDialog(): Promise<string[]> {
    if (hasNativeIpc()) {
      return invokeTauri<string[]>("pick_open_file_dialog");
    }
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      directory: false,
      multiple: true,
      title: "打开文件",
      filters: [
        {
          name: "Markdown 文档",
          extensions: ["md", "markdown", "mdown", "mkd"],
        },
        {
          name: "嵌入式源码与脚本",
          extensions: [
            "c",
            "h",
            "cpp",
            "hpp",
            "cc",
            "hh",
            "s",
            "S",
            "asm",
            "ld",
            "sct",
            "cmake",
            "txt",
            "json",
            "yaml",
            "yml",
          ],
        },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (Array.isArray(selected)) return selected.filter((s): s is string => typeof s === "string");
    return typeof selected === "string" ? [selected] : [];
  },

  async saveFileDialog(defaultName = "未命名.md"): Promise<string | null> {
    if (hasNativeIpc()) {
      return invokeTauri<string | null>("pick_save_file_dialog", { defaultName });
    }
    const { save } = await import("@tauri-apps/plugin-dialog");
    const selected = await save({
      title: "另存为",
      defaultPath: defaultName,
      filters: [
        { name: "Markdown 文档", extensions: ["md", "markdown"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    return typeof selected === "string" ? selected : null;
  },

  async openWorkspace(path: string): Promise<WorkspaceDiscovery> {
    const discovery = await invokeTauri<WorkspaceDiscovery>("open_workspace", { path });
    projectRequests.clear();
    syntaxRequests.clear();
    return discovery;
  },

  async openWorkspaceBundle(
    path: string,
    tabPaths: string[] = [],
    fallbackIfEmpty = true,
    skipIfPendingLaunch = false
  ): Promise<WorkspaceBundleResponse> {
    const res = await invokeTauri<WorkspaceBundleResponse>("open_workspace_bundle", {
      path,
      tabPaths,
      fallbackIfEmpty,
      skipIfPendingLaunch,
    });
    if (res.status === "loaded") {
      projectRequests.clear();
      syntaxRequests.clear();
    }
    return res;
  },

  async initWorkspaceDir(): Promise<WorkspaceDiscovery> {
    return invokeTauri<WorkspaceDiscovery>("init_workspace_dir");
  },

  async listWorkspaceTree(): Promise<TreeNode[]> {
    return invokeTauri<TreeNode[]>("list_workspace_tree");
  },

  async readMarkdownFile(relPath: string): Promise<string> {
    return invokeTauri<string>("read_markdown_file", { path: relPath });
  },

  async writeMarkdownFile(relPath: string, content: string): Promise<void> {
    return invokeTauri<void>("write_markdown_file", { path: relPath, content });
  },

  async createMarkdownFile(relPath: string, initialContent: string): Promise<string> {
    return invokeTauri<string>("create_markdown_file", {
      relPath,
      initialContent,
    });
  },

  async createDir(relPath: string): Promise<void> {
    const clean = relPath.replace(/^\/+|\/+$/g, "");
    return invokeTauri<void>("create_workspace_dir", { relPath: clean });
  },

  async renameEntry(oldRelPath: string, newRelPath: string): Promise<void> {
    const oldClean = oldRelPath.replace(/^\/+|\/+$/g, "");
    const newClean = newRelPath.replace(/^\/+|\/+$/g, "");
    return invokeTauri<void>("rename_workspace_entry", {
      oldRelPath: oldClean,
      newRelPath: newClean,
    });
  },

  async deleteEntry(relPath: string): Promise<void> {
    const clean = relPath.replace(/^\/+|\/+$/g, "");
    return invokeTauri<void>("delete_workspace_entry", { relPath: clean });
  },

  async statFile(relPath: string): Promise<{ exists: boolean; mtimeMs: number; size: number }> {
    return invokeTauri<{ exists: boolean; mtimeMs: number; size: number }>("stat_workspace_file", {
      path: relPath,
    });
  },

  async savePastedAsset(
    currentDocPath: string | null,
    ext: string,
    base64Data: string
  ): Promise<SavedAsset> {
    return invokeTauri<SavedAsset>("save_pasted_asset", {
      currentDocPath,
      ext,
      base64Data,
    });
  },

  async extractHtmlDiagram(
    currentDocPath: string | null,
    title: string,
    htmlContent: string,
    pngBase64?: string | null
  ): Promise<ExtractedDiagram> {
    return invokeTauri<ExtractedDiagram>("extract_html_diagram", {
      currentDocPath,
      title,
      htmlContent,
      pngBase64: pngBase64 ?? null,
    });
  },

  async readDiagramSource(
    currentDocPath: string | null,
    pngSrc: string,
    emdeParam: string
  ): Promise<string> {
    return invokeTauri<string>("read_diagram_source", {
      currentDocPath,
      pngSrc,
      emdeParam,
    });
  },

  async highlightCode(
    language: string,
    code: string,
    current?: () => boolean,
    anchor?: { anchorSrc?: string; anchorStartLine?: number | null }
  ): Promise<HighlightSpan[]> {
    const anchorSrc = anchor?.anchorSrc || undefined;
    const anchorStartLine = anchor?.anchorStartLine ?? undefined;
    const key = anchorSrc
      ? JSON.stringify(["highlight_code", language, code, anchorSrc, anchorStartLine ?? 0])
      : JSON.stringify(["highlight_code", language, code]);
    const payload: Record<string, unknown> = { language, code };
    if (anchorSrc) payload.anchorSrc = anchorSrc;
    if (anchorStartLine != null) payload.anchorStartLine = anchorStartLine;
    return syntaxRequests.run(
      key,
      () => invokeTauri<HighlightSpan[]>("highlight_code", payload),
      (rows) => rows.length * 96,
      current
    );
  },

  async analyzeCodeSyntax(
    language: string,
    code: string,
    current?: () => boolean,
    anchor?: { anchorSrc?: string; anchorStartLine?: number | null }
  ): Promise<CodeSyntaxResult> {
    const anchorSrc = anchor?.anchorSrc || undefined;
    const anchorStartLine = anchor?.anchorStartLine ?? undefined;
    const key = anchorSrc
      ? JSON.stringify(["analyze_code_syntax", language, code, anchorSrc, anchorStartLine ?? 0])
      : JSON.stringify(["analyze_code_syntax", language, code]);
    const payload: Record<string, unknown> = { language, code };
    if (anchorSrc) payload.anchorSrc = anchorSrc;
    if (anchorStartLine != null) payload.anchorStartLine = anchorStartLine;
    return syntaxRequests.run(
      key,
      () => invokeTauri<CodeSyntaxResult>("analyze_code_syntax", payload),
      (res) => (res.spans.length + res.folds.length) * 96,
      current
    );
  },

  async highlightMarkdownFences(
    fences: FenceHighlightRequest[],
    current?: () => boolean
  ): Promise<HighlightSpan[]> {
    if (!fences.length) return [];
    const key = JSON.stringify([
      "highlight_markdown_fences",
      fences.map((f) => [
        f.language,
        f.byteOffset,
        f.anchorSrc ?? "",
        f.anchorStartLine ?? 0,
        f.code,
      ]),
    ]);
    return syntaxRequests.run(
      key,
      () => invokeTauri<HighlightSpan[]>("highlight_markdown_fences", { fences }),
      (rows) => rows.length * 96,
      current
    );
  },

  async getCodeFolds(
    language: string,
    code: string,
    current?: () => boolean
  ): Promise<FoldRange[]> {
    return syntaxRequests.run(
      JSON.stringify(["get_code_folds", language, code]),
      () => invokeTauri<FoldRange[]>("get_code_folds", { language, code }),
      (rows) => rows.length * 96,
      current
    );
  },

  async runProofreadScan(
    currentDocPath: string | null,
    markdown: string
  ): Promise<ProofreadIssue[]> {
    return invokeTauri<ProofreadIssue[]>("run_proofread_scan", {
      currentDocPath,
      markdown,
    });
  },

  async loadF8Highlights(docKey: string): Promise<F8HighlightEntry[]> {
    return invokeTauri<F8HighlightEntry[]>("load_f8_highlights", { docKey });
  },

  async saveF8Highlights(docKey: string, entries: F8HighlightEntry[]): Promise<void> {
    return invokeTauri<void>("save_f8_highlights", { docKey, entries });
  },

  resolveAssetUrl(currentDocPath: string | null, rawSrc: string): string {
    const clean = rawSrc.split("#")[0];
    if (
      clean.startsWith("http://") ||
      clean.startsWith("https://") ||
      clean.startsWith("data:") ||
      clean.startsWith("blob:")
    ) {
      return clean;
    }
    const rel = resolveRelativePath(currentDocPath, clean);
    const isAbs = isAbsolutePath(rel);
    const encoded = rel
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const isWindows =
      typeof navigator === "undefined" || /Windows/i.test(navigator.userAgent);
    const origin = isWindows ? "http://emde-asset.localhost" : "emde-asset://localhost";
    return isAbs ? `${origin}/__abs__/${encoded}` : `${origin}/${encoded}`;
  },

  /* ==================== Anchors, Diff, History, Watcher & Code Semantics ==================== */

  async checkDocAnchors(
    currentDocPath: string | null,
    markdown: string
  ): Promise<AnchorCheckResult[]> {
    return invokeTauri<AnchorCheckResult[]>("check_doc_anchors", {
      currentDocPath,
      markdown,
    });
  },

  async computeTextDiff(
    oldText: string,
    newText: string,
    contextLines = 2
  ): Promise<TextDiffResult> {
    return invokeTauri<TextDiffResult>("compute_text_diff", {
      oldText,
      newText,
      contextLines,
    });
  },

  async applyTextHunks(
    baseText: string,
    incomingText: string,
    acceptedHunkIds: string[],
    contextLines = 2
  ): Promise<string> {
    return invokeTauri<string>("apply_text_hunks", {
      baseText,
      incomingText,
      acceptedHunkIds,
      contextLines,
    });
  },

  async recordDocSnapshot(
    docKey: string,
    content: string,
    reason: string
  ): Promise<HistoryEntry | null> {
    return invokeTauri<HistoryEntry | null>("record_doc_snapshot", {
      docKey,
      content,
      reason,
    });
  },

  async listDocSnapshots(docKey: string): Promise<HistoryEntry[]> {
    return invokeTauri<HistoryEntry[]>("list_doc_snapshots", { docKey });
  },

  async readDocSnapshot(docKey: string, snapshotId: string): Promise<string> {
    return invokeTauri<string>("read_doc_snapshot", { docKey, snapshotId });
  },

  async ensureCodeProject(force = false): Promise<ProjectCompileInfo> {
    return invokeTauri<ProjectCompileInfo>("ensure_code_project", { force });
  },

  async getCodeEngineStatus(): Promise<ClangdStatus> {
    return invokeTauri<ClangdStatus>("get_code_engine_status");
  },

  async analyzeCodeSemantics(
    params: {
      relPath?: string;
      anchorSrc?: string | null;
      code: string;
      peerCode?: string | null;
      docPath?: string | null;
      language: string;
      abi?: AbiSpec;
      allowClangd?: boolean;
    },
    current?: () => boolean
  ): Promise<CodeSemanticsResult> {
    const args = {
      code: params.code,
      peerCode: params.peerCode || null,
      docPath: params.docPath || null,
      language: params.language,
      relPath: params.relPath ?? null,
      anchorSrc: params.anchorSrc ?? null,
      abiPointerBits: params.abi?.pointerBits ?? null,
      abiEndian: params.abi?.endian ?? null,
      abiPack: params.abi?.pack ?? null,
      allowClangd: params.allowClangd ?? false,
    };
    const result = await projectRequests.run(
      JSON.stringify(["analyze_code_semantics", args]),
      () => invokeTauri<CodeSemanticsResult>("analyze_code_semantics", args),
      undefined,
      current
    );
    if (params.allowClangd && result.engineMode === "clangd" && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("emde:engine-status-dirty"));
    }
    return result;
  },

  async lookupCodeSymbol(
    params: {
      relPath?: string;
      symbolName: string;
      code: string;
      peerCode?: string | null;
      docPath?: string | null;
      language: string;
      line?: number;
      col?: number;
      anchorSrc?: string | null;
      anchorStartLine?: number | null;
      allowClangd?: boolean;
      abi?: AbiSpec;
      includeContextLines?: boolean;
    },
    current?: () => boolean
  ): Promise<SymbolLookupResult> {
    const args = {
      symbolName: params.symbolName,
      code: params.code,
      peerCode: params.peerCode || null,
      docPath: params.docPath || null,
      language: params.language,
      line: params.line ?? null,
      col: params.col ?? null,
      relPath: params.relPath ?? null,
      anchorSrc: params.anchorSrc ?? null,
      anchorStartLine: params.anchorStartLine ?? null,
      allowClangd: params.allowClangd ?? false,
      abiPointerBits: params.abi?.pointerBits ?? null,
      abiEndian: params.abi?.endian ?? null,
      abiPack: params.abi?.pack ?? null,
      includeContextLines: params.includeContextLines ?? true,
    };
    const result = await projectRequests.run(
      JSON.stringify(["lookup_code_symbol", args]),
      () => invokeTauri<SymbolLookupResult>("lookup_code_symbol", args),
      undefined,
      current
    );
    if (params.allowClangd && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("emde:engine-status-dirty"));
    }
    return result;
  },

  async findCodeReferences(
    query: ReferenceQuery,
    dirtyOverrides?: Record<string, string>,
    includeMarkdown = true
  ): Promise<ReferenceHit[]> {
    return invokeTauri<ReferenceHit[]>("find_code_references", {
      symbol: query.symbol,
      origin: query.origin ?? null,
      dirtyOverrides: dirtyOverrides && Object.keys(dirtyOverrides).length > 0 ? dirtyOverrides : null,
      includeMarkdown,
    });
  },

  async inspectSourceAnchor(
    rawComment: string,
    currentDocPath?: string | null
  ): Promise<SymbolLocation | null> {
    return invokeTauri<SymbolLocation | null>("inspect_source_anchor", {
      rawComment,
      currentDocPath: currentDocPath ?? null,
    });
  },

  async openBinarySource(path: string): Promise<BinarySourceInfo> {
    return invokeTauri<BinarySourceInfo>("open_binary_source", { path });
  },

  async readBinarySlice(handle: string, offset: number, length: number): Promise<Uint8Array> {
    const raw = await invokeTauri<ArrayBuffer | number[]>("read_binary_slice", {
      handle,
      offset,
      length,
    });
    return raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw);
  },

  async closeBinarySource(handle: string): Promise<boolean> {
    return invokeTauri<boolean>("close_binary_source", { handle });
  },

  async analyzeHexBlock(params: {
    code: string;
    docPath?: string | null;
    peerCode?: string | null;
    overrides?: HexAnalysisOverrides | null;
  }): Promise<HexAnalysisResult> {
    return invokeTauri<HexAnalysisResult>("analyze_hex_block", {
      code: params.code,
      docPath: params.docPath ?? null,
      peerCode: params.peerCode ?? null,
      overrides: params.overrides ?? null,
    });
  },

  async analyzeHexDiff(params: {
    code: string;
    docPath?: string | null;
  }): Promise<HexDiffResult> {
    return invokeTauri<HexDiffResult>("analyze_hex_diff", {
      code: params.code,
      docPath: params.docPath ?? null,
    });
  },

  async inspectHexSelection(params: {
    bytes?: number[] | null;
    binaryHandle?: string | null;
    offset: number;
    length: number;
    endian?: "little" | "big";
  }): Promise<HexSelectionInspection> {
    return invokeTauri<HexSelectionInspection>("inspect_hex_selection", {
      bytes: params.bytes ?? null,
      binaryHandle: params.binaryHandle ?? null,
      offset: params.offset,
      length: params.length,
      endian: params.endian ?? "little",
    });
  },

  async ensureSvdIndex(params?: {
    frontmatterYaml?: string | null;
    extraPaths?: string[] | null;
  }): Promise<SvdChipSummary[]> {
    return invokeTauri<SvdChipSummary[]>("ensure_svd_index", {
      frontmatterYaml: params?.frontmatterYaml ?? null,
      extraPaths: params?.extraPaths ?? null,
    });
  },

  async mountSvdFile(path: string): Promise<SvdChipSummary[]> {
    return invokeTauri<SvdChipSummary[]>("mount_svd_file", { path });
  },

  async setActiveSvdChip(chipId: string): Promise<SvdChipSummary[]> {
    return invokeTauri<SvdChipSummary[]>("set_active_svd_chip", { chipId });
  },

  async listSvdChips(): Promise<SvdChipSummary[]> {
    return invokeTauri<SvdChipSummary[]>("list_svd_chips");
  },

  async listSvdPeripherals(chipHint?: string | null): Promise<SvdPeripheralSummary[]> {
    return invokeTauri<SvdPeripheralSummary[]>("list_svd_peripherals", {
      chipHint: chipHint ?? null,
    });
  },

  async lookupSvdRegister(
    query: string,
    chipHint?: string | null
  ): Promise<SvdLookupHit | null> {
    return invokeTauri<SvdLookupHit | null>("lookup_svd_register", {
      query,
      chipHint: chipHint ?? null,
    });
  },

  async analyzeRegBlock(
    code: string,
    frontmatterYaml?: string | null
  ): Promise<RegBlockResult> {
    return invokeTauri<RegBlockResult>("analyze_reg_block", {
      code,
      frontmatterYaml: frontmatterYaml ?? null,
    });
  },

  async analyzeRegDiff(
    code: string,
    frontmatterYaml?: string | null
  ): Promise<RegDiffResult> {
    return invokeTauri<RegDiffResult>("analyze_reg_diff", {
      code,
      frontmatterYaml: frontmatterYaml ?? null,
    });
  },

  async loadAnnotationSidecar(
    currentDocPath: string | null,
    imgSrc: string,
    annParam: string
  ): Promise<LoadedAnnotationSidecar> {
    return invokeTauri<LoadedAnnotationSidecar>("load_annotation_sidecar", {
      currentDocPath,
      imgSrc,
      annParam,
    });
  },

  async createAnnotationForImage(
    currentDocPath: string | null,
    rawImageSrc: string,
    altText: string
  ): Promise<CreatedAnnotationSidecar> {
    return invokeTauri<CreatedAnnotationSidecar>("create_annotation_for_image", {
      currentDocPath,
      rawImageSrc,
      altText,
    });
  },

  async saveAnnotationSidecar(params: {
    currentDocPath: string | null;
    imgSrc: string;
    annParam: string;
    doc: AnnotationDocument;
    pngBase64?: string | null;
  }): Promise<LoadedAnnotationSidecar> {
    return invokeTauri<LoadedAnnotationSidecar>("save_annotation_sidecar", {
      currentDocPath: params.currentDocPath,
      imgSrc: params.imgSrc,
      annParam: params.annParam,
      doc: params.doc,
      pngBase64: params.pngBase64 ?? null,
    });
  },

  async generateAgentRules(target: AgentRuleTarget): Promise<AgentRuleWriteResult> {
    return invokeTauri<AgentRuleWriteResult>("generate_agent_rules", { target });
  },

  async exportInteractiveHtml(params: {
    markdown: string;
    title: string;
    theme: ThemeMode;
    docPath?: string | null;
    outputPath: string;
    mermaidSvgs?: Record<string, string>;
  }): Promise<ExportHtmlResult> {
    return invokeTauri<ExportHtmlResult>("export_interactive_html", {
      markdown: params.markdown,
      title: params.title,
      theme: params.theme,
      docPath: params.docPath ?? null,
      outputPath: params.outputPath,
      mermaidSvgs: params.mermaidSvgs ?? {},
    });
  },

  async listWorkspaceSymbols(): Promise<SymbolSummary[]> {
    return invokeTauri<SymbolSummary[]>("list_workspace_symbols");
  },

  async getInputMethodState(): Promise<InputMethodState | null> {
    if (!hasNativeIpc()) return null;
    try {
      return await invokeTauri<InputMethodState>("get_input_method_state");
    } catch {
      return null;
    }
  },

  async revealMainWindow(theme: ThemeMode): Promise<void> {
    if (!hasNativeIpc()) return;
    try {
      await invokeTauri<void>("reveal_main_window", { theme });
    } catch {
      // ignore if window already revealed or unavailable
    }
  },

  async setWindowTheme(theme: ThemeMode): Promise<void> {
    if (!hasNativeIpc()) return;
    try {
      await invokeTauri<void>("set_window_theme", { theme });
    } catch {
      // ignore
    }
  },

  async openExternalUrl(url: string): Promise<void> {
    const trimmed = url.trim();
    if (!/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return;
    await invokeTauri<void>("open_external_url", { url: trimmed });
  },

  async onWorkspaceFsChange(listener: (ev: WorkspaceFsEvent) => void): Promise<() => void> {
    const unlisten = await listen<WorkspaceFsEvent>("emde:fs-change", (ev) => {
      listener(ev.payload);
    });
    return unlisten;
  },

  /* ==================== Desktop Native Integration & Standalone External Files ==================== */

  async readExternalFile(absPath: string): Promise<string> {
    return invokeTauri<string>("read_external_file", { absPath });
  },

  async writeExternalFile(absPath: string, content: string): Promise<string> {
    return invokeTauri<string>("write_external_file", { absPath, content });
  },

  async statExternalFile(
    absPath: string
  ): Promise<{ exists: boolean; mtimeMs: number; size: number }> {
    return invokeTauri<{ exists: boolean; mtimeMs: number; size: number }>("stat_external_file", {
      absPath,
    });
  },

  async saveExternalPastedAsset(
    docAbsPath: string,
    ext: string,
    base64Data: string
  ): Promise<SavedAsset> {
    return invokeTauri<SavedAsset>("save_external_pasted_asset", {
      docAbsPath,
      ext,
      base64Data,
    });
  },

  async importDroppedImage(
    imageAbsPath: string,
    currentDocPath: string | null,
    isExternalDoc: boolean
  ): Promise<SavedAsset> {
    return invokeTauri<SavedAsset>("import_dropped_image", {
      imageAbsPath,
      currentDocPath,
      isExternalDoc,
    });
  },

  async takePendingLaunchTargets(): Promise<LaunchTarget[]> {
    try {
      return await invokeTauri<LaunchTarget[]>("take_pending_launch_targets");
    } catch {
      return [];
    }
  },

  async inspectLaunchPath(path: string): Promise<LaunchTarget | null> {
    try {
      return await invokeTauri<LaunchTarget>("inspect_launch_path", { path });
    } catch {
      return null;
    }
  },

  async onOpenTargets(listener: (targets: LaunchTarget[]) => void): Promise<() => void> {
    return listen<LaunchTarget[]>("emde:open-targets", (ev) => {
      if (Array.isArray(ev.payload) && ev.payload.length > 0) {
        listener(ev.payload);
      }
    });
  },

  async setWindowTitle(title: string): Promise<void> {
    if (typeof document !== "undefined") {
      document.title = title;
    }
    if (!hasNativeIpc()) return;
    try {
      await invokeTauri<void>("set_window_title", { title });
    } catch {
      // ignore
    }
  },

  async toggleWindowFullscreen(): Promise<boolean> {
    try {
      return await invokeTauri<boolean>("toggle_window_fullscreen");
    } catch {
      return false;
    }
  },

  async revealInExplorer(path: string): Promise<void> {
    await invokeTauri<void>("reveal_in_explorer", { path });
  },

  async getWindowsIntegrationStatus(): Promise<WindowsIntegrationStatus> {
    return invokeTauri<WindowsIntegrationStatus>("get_windows_integration_status");
  },

  async setWindowsFileAssociations(enabled: boolean): Promise<WindowsIntegrationStatus> {
    return invokeTauri<WindowsIntegrationStatus>("set_windows_file_associations", { enabled });
  },

  async setWindowsContextMenu(enabled: boolean): Promise<WindowsIntegrationStatus> {
    return invokeTauri<WindowsIntegrationStatus>("set_windows_context_menu", { enabled });
  },

  async setWindowsCliPath(enabled: boolean): Promise<WindowsIntegrationStatus> {
    return invokeTauri<WindowsIntegrationStatus>("set_windows_cli_path", { enabled });
  },

  async openWindowsDefaultApps(): Promise<void> {
    await invokeTauri<void>("open_windows_default_apps");
  },

  /* ==================== Phase 4.1: MemMap & Engineering Calc ==================== */

  async analyzeMemmapBlock(code: string): Promise<MemMapResult> {
    return invokeTauri<MemMapResult>("analyze_memmap_block", { code });
  },

  async analyzeCalcBlock(
    code: string,
    overrides?: Record<string, CalcOverrideValue>
  ): Promise<CalcBlockResult> {
    return invokeTauri<CalcBlockResult>("analyze_calc_block", {
      code,
      overrides: overrides ?? null,
    });
  },

  /* ==================== Phase 4.3 & 4.4: EasyEDA Netlist & Cross-Search ==================== */

  async ensureEdaIndex(): Promise<EdaProjectSummary[]> {
    return invokeTauri<EdaProjectSummary[]>("ensure_eda_index");
  },

  async listEdaProjects(): Promise<EdaProjectSummary[]> {
    return invokeTauri<EdaProjectSummary[]>("list_eda_projects");
  },

  async getEdaProjectOverview(projectHint?: string): Promise<EdaProjectOverview | null> {
    return invokeTauri<EdaProjectOverview | null>("get_eda_project_overview", {
      projectHint: projectHint ?? null,
    });
  },

  async lookupEdaComponent(
    designator: string,
    projectHint?: string
  ): Promise<EdaComponentHit | null> {
    return invokeTauri<EdaComponentHit | null>("lookup_eda_component", {
      designator,
      projectHint: projectHint ?? null,
    });
  },

  async lookupEdaNet(netName: string, projectHint?: string): Promise<EdaNetHit | null> {
    return invokeTauri<EdaNetHit | null>("lookup_eda_net", {
      netName,
      projectHint: projectHint ?? null,
    });
  },

  async searchEdaSymbols(query: string, limit = 30): Promise<EdaSearchHit[]> {
    return invokeTauri<EdaSearchHit[]>("search_eda_symbols", { query, limit });
  },

  async searchSvdRegisters(query: string, limit = 30): Promise<SvdRegisterSearchHit[]> {
    return invokeTauri<SvdRegisterSearchHit[]>("search_svd_registers", { query, limit });
  },

  async saveEdaFallbackPng(
    docPath: string | null,
    targetPath: string,
    pngBase64: string
  ): Promise<string> {
    return invokeTauri<string>("save_eda_fallback_png", {
      docPath,
      targetPath,
      pngBase64,
    });
  },
};
