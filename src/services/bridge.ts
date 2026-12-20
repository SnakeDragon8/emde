import { syntaxRequests, projectRequests } from "./codeRequests";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ReferenceHit, ReferenceQuery } from "./references";
import type {
  AbiSpec,
  AnchorCheckResult,
  ClangdStatus,
  CodeSemanticsResult,
  ExtractedDiagram,
  F8HighlightEntry,
  FenceHighlightRequest,
  FoldRange,
  HighlightSpan,
  HistoryEntry,
  InputMethodState,
  ProjectCompileInfo,
  ProofreadIssue,
  SavedAsset,
  SymbolLookupResult,
  SymbolSummary,
  TextDiffResult,
  ThemeMode,
  TreeNode,
  WorkspaceDiscovery,
  WorkspaceFsEvent,
} from "@/types/emde";
import { resolveRelativePath } from "@/utils/path";
import { isTauriRuntime } from "./runtime";

export { isTauriRuntime };

export interface WorkspaceBundle {
  discovery: WorkspaceDiscovery;
  tree: TreeNode[];
  files: Record<string, string>;
}

export interface CodeSyntaxResult {
  spans: HighlightSpan[];
  folds: FoldRange[];
}

type WebBridgeApi = typeof import("./webBridge").webBridge;
let loadedWebBridge: WebBridgeApi | null = null;
let webBridgePromise: Promise<WebBridgeApi> | null = null;

function loadWebBridge(): Promise<WebBridgeApi> {
  if (loadedWebBridge) return Promise.resolve(loadedWebBridge);
  return (webBridgePromise ??= import("./webBridge").then((m) => {
    loadedWebBridge = m.webBridge;
    return m.webBridge;
  }));
}

// In browser preview / Playwright E2E, eagerly warm webBridge so `window.__EMDE_MOCK__`
// is registered immediately; Tauri desktop runtime NEVER loads mockBackend or phase2Fallback.
if (typeof window !== "undefined" && !isTauriRuntime()) {
  void loadWebBridge();
}

function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(cmd, args);
}

export const bridge = {
  async openWorkspaceDialog(): Promise<string | null> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).openWorkspaceDialog();
    }
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({ directory: true, multiple: false, title: "打开工作区目录" });
    return typeof selected === "string" ? selected : null;
  },

  async openWorkspace(path: string): Promise<WorkspaceDiscovery> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).openWorkspace(path);
    }
    const discovery = await invokeTauri<WorkspaceDiscovery>("open_workspace", { path });
    projectRequests.clear();
    syntaxRequests.clear();
    return discovery;
  },

  async openWorkspaceBundle(
    path: string,
    tabPaths: string[] = [],
    fallbackIfEmpty = true
  ): Promise<WorkspaceBundle> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).openWorkspaceBundle(path, tabPaths);
    }
    let bundle: WorkspaceBundle | null = null;
    try {
      const raw = await invokeTauri<WorkspaceBundle>("open_workspace_bundle", {
        path,
        tabPaths,
        fallbackIfEmpty,
      });
      if (raw && typeof raw === "object" && "discovery" in raw && raw.discovery && Array.isArray(raw.tree)) {
        bundle = raw;
      }
    } catch {
      // Fall back to legacy open_workspace + list_workspace_tree when mocked or unavailable.
    }
    if (!bundle) {
      const discovery = await invokeTauri<WorkspaceDiscovery>("open_workspace", { path });
      const tree = await invokeTauri<TreeNode[]>("list_workspace_tree");
      bundle = { discovery, tree, files: {} };
    }
    projectRequests.clear();
    syntaxRequests.clear();
    return bundle;
  },

  async initWorkspaceDir(): Promise<WorkspaceDiscovery> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).initWorkspaceDir();
    }
    return invokeTauri<WorkspaceDiscovery>("init_workspace_dir");
  },

  async listWorkspaceTree(): Promise<TreeNode[]> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).listWorkspaceTree();
    }
    return invokeTauri<TreeNode[]>("list_workspace_tree");
  },

  async readMarkdownFile(relPath: string): Promise<string> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).readMarkdownFile(relPath);
    }
    return invokeTauri<string>("read_markdown_file", { path: relPath });
  },

  async writeMarkdownFile(relPath: string, content: string): Promise<void> {
    if (!isTauriRuntime()) {
      (await loadWebBridge()).writeMarkdownFile(relPath, content);
      return;
    }
    return invokeTauri<void>("write_markdown_file", { path: relPath, content });
  },

  async createMarkdownFile(relPath: string, initialContent: string): Promise<string> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).createMarkdownFile(relPath, initialContent);
    }
    return invokeTauri<string>("create_markdown_file", {
      relPath,
      initialContent,
    });
  },

  async createDir(relPath: string): Promise<void> {
    const clean = relPath.replace(/^\/+|\/+$/g, "");
    if (!isTauriRuntime()) {
      (await loadWebBridge()).createDir(clean);
      return;
    }
    return invokeTauri<void>("create_workspace_dir", { relPath: clean });
  },

  async renameEntry(oldRelPath: string, newRelPath: string): Promise<void> {
    const oldClean = oldRelPath.replace(/^\/+|\/+$/g, "");
    const newClean = newRelPath.replace(/^\/+|\/+$/g, "");
    if (!isTauriRuntime()) {
      (await loadWebBridge()).renameEntry(oldClean, newClean);
      return;
    }
    return invokeTauri<void>("rename_workspace_entry", {
      oldRelPath: oldClean,
      newRelPath: newClean,
    });
  },

  async deleteEntry(relPath: string): Promise<void> {
    const clean = relPath.replace(/^\/+|\/+$/g, "");
    if (!isTauriRuntime()) {
      (await loadWebBridge()).deleteEntry(clean);
      return;
    }
    return invokeTauri<void>("delete_workspace_entry", { relPath: clean });
  },

  async statFile(relPath: string): Promise<{ exists: boolean; mtimeMs: number; size: number }> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).statFile(relPath);
    }
    return invokeTauri<{ exists: boolean; mtimeMs: number; size: number }>("stat_workspace_file", {
      path: relPath,
    });
  },

  async savePastedAsset(
    currentDocPath: string | null,
    ext: string,
    base64Data: string
  ): Promise<SavedAsset> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).savePastedAsset(currentDocPath, ext, base64Data);
    }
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
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).extractHtmlDiagram(
        currentDocPath,
        title,
        htmlContent,
        pngBase64
      );
    }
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
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).readDiagramSource(currentDocPath, pngSrc, emdeParam);
    }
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
    if (!isTauriRuntime()) {
      return [];
    }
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
    if (!isTauriRuntime()) {
      return { spans: [], folds: [] };
    }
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
      async () => {
        try {
          const raw = await invokeTauri<CodeSyntaxResult>("analyze_code_syntax", payload);
          if (raw && typeof raw === "object" && Array.isArray(raw.spans) && Array.isArray(raw.folds)) {
            return raw;
          }
        } catch {
          // Fall back to separate highlight_code + get_code_folds when mocked or unavailable.
        }
        const [spans, folds] = await Promise.all([
          invokeTauri<HighlightSpan[]>("highlight_code", payload).catch(() => []),
          invokeTauri<FoldRange[]>("get_code_folds", { language, code }).catch(() => []),
        ]);
        return {
          spans: Array.isArray(spans) ? spans : [],
          folds: Array.isArray(folds) ? folds : [],
        };
      },
      (res) => (res.spans.length + res.folds.length) * 96,
      current
    );
  },

  async highlightMarkdownFences(
    fences: FenceHighlightRequest[],
    current?: () => boolean
  ): Promise<HighlightSpan[]> {
    if (!fences.length) return [];
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).highlightMarkdownFences(fences);
    }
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
    if (!isTauriRuntime()) {
      return [];
    }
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
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).runProofreadScan(currentDocPath, markdown);
    }
    return invokeTauri<ProofreadIssue[]>("run_proofread_scan", {
      currentDocPath,
      markdown,
    });
  },

  async loadF8Highlights(docKey: string): Promise<F8HighlightEntry[]> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).loadF8Highlights(docKey);
    }
    return invokeTauri<F8HighlightEntry[]>("load_f8_highlights", { docKey });
  },

  async saveF8Highlights(docKey: string, entries: F8HighlightEntry[]): Promise<void> {
    if (!isTauriRuntime()) {
      (await loadWebBridge()).saveF8Highlights(docKey, entries);
      return;
    }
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
    if (!isTauriRuntime()) {
      return loadedWebBridge ? loadedWebBridge.resolveAssetUrl(rel, clean) : clean;
    }
    const encoded = rel
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    return `http://emde-asset.localhost/${encoded}`;
  },

  /* ==================== Phase 2: Anchors, Diff, History, Watcher & Code Semantics ==================== */

  async checkDocAnchors(
    currentDocPath: string | null,
    markdown: string
  ): Promise<AnchorCheckResult[]> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).checkDocAnchors(markdown);
    }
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
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).computeTextDiff(oldText, newText, contextLines);
    }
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
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).applyTextHunks(
        baseText,
        incomingText,
        acceptedHunkIds,
        contextLines
      );
    }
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
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).recordDocSnapshot(docKey, content, reason);
    }
    return invokeTauri<HistoryEntry | null>("record_doc_snapshot", {
      docKey,
      content,
      reason,
    });
  },

  async listDocSnapshots(docKey: string): Promise<HistoryEntry[]> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).listDocSnapshots(docKey);
    }
    return invokeTauri<HistoryEntry[]>("list_doc_snapshots", { docKey });
  },

  async readDocSnapshot(docKey: string, snapshotId: string): Promise<string> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).readDocSnapshot(docKey, snapshotId);
    }
    return invokeTauri<string>("read_doc_snapshot", { docKey, snapshotId });
  },

  async ensureCodeProject(force = false): Promise<ProjectCompileInfo> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).ensureCodeProject();
    }
    return invokeTauri<ProjectCompileInfo>("ensure_code_project", { force });
  },

  async getCodeEngineStatus(): Promise<ClangdStatus> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).getCodeEngineStatus();
    }
    return invokeTauri<ClangdStatus>("get_code_engine_status");
  },

  async analyzeCodeSemantics(
    params: {
      relPath?: string;
      code: string;
      language: string;
      abi?: AbiSpec;
      allowClangd?: boolean;
    },
    current?: () => boolean
  ): Promise<CodeSemanticsResult> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).analyzeCodeSemantics(params);
    }
    const args = {
      code: params.code,
      language: params.language,
      relPath: params.relPath ?? null,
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
    if (params.allowClangd && result.engineMode === "clangd") {
      window.dispatchEvent(new CustomEvent("emde:engine-status-dirty"));
    }
    return result;
  },

  async lookupCodeSymbol(params: {
    relPath?: string;
    symbolName: string;
    code: string;
    language: string;
    line?: number;
    col?: number;
    anchorSrc?: string | null;
    anchorStartLine?: number | null;
    allowClangd?: boolean;
    abi?: AbiSpec;
  }): Promise<SymbolLookupResult> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).lookupCodeSymbol(params);
    }
    const args = {
      symbolName: params.symbolName,
      code: params.code,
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
    };
    const result = await projectRequests.run(
      JSON.stringify(["lookup_code_symbol", args]),
      () => invokeTauri<SymbolLookupResult>("lookup_code_symbol", args)
    );
    if (params.allowClangd && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("emde:engine-status-dirty"));
    }
    return result;
  },

  async findCodeReferences(query: ReferenceQuery): Promise<ReferenceHit[]> {
    if (isTauriRuntime()) {
      return invokeTauri<ReferenceHit[]>("find_code_references", {
        symbol: query.symbol,
        origin: query.origin ?? null,
      });
    }
    return (await loadWebBridge()).findCodeReferences(query);
  },

  async listWorkspaceSymbols(): Promise<SymbolSummary[]> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).listWorkspaceSymbols();
    }
    return invokeTauri<SymbolSummary[]>("list_workspace_symbols");
  },

  async getInputMethodState(): Promise<InputMethodState | null> {
    if (!isTauriRuntime()) return null;
    try {
      return await invokeTauri<InputMethodState>("get_input_method_state");
    } catch {
      return null;
    }
  },

  async revealMainWindow(theme: ThemeMode): Promise<void> {
    if (!isTauriRuntime()) return;
    try {
      await invokeTauri<void>("reveal_main_window", { theme });
    } catch {
      // ignore if window already revealed or unavailable
    }
  },

  async setWindowTheme(theme: ThemeMode): Promise<void> {
    if (!isTauriRuntime()) return;
    try {
      await invokeTauri<void>("set_window_theme", { theme });
    } catch {
      // ignore
    }
  },

  async openExternalUrl(url: string): Promise<void> {
    const trimmed = url.trim();
    if (!/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return;
    if (!isTauriRuntime()) {
      window.open(trimmed, "_blank", "noopener,noreferrer");
      return;
    }
    await invokeTauri<void>("open_external_url", { url: trimmed });
  },

  async onWorkspaceFsChange(listener: (ev: WorkspaceFsEvent) => void): Promise<() => void> {
    if (!isTauriRuntime()) {
      return (await loadWebBridge()).onWorkspaceFsChange(listener);
    }
    const unlisten = await listen<WorkspaceFsEvent>("emde:fs-change", (ev) => {
      listener(ev.payload);
    });
    return unlisten;
  },
};
