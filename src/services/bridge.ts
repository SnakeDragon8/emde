import { syntaxRequests, projectRequests } from "./codeRequests";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { cLanguage, scanReferences, type ReferenceHit, type ReferenceQuery } from "./references";
import type {
  AbiSpec,
  AnchorCheckResult,
  ClangdStatus,
  CodeSemanticsResult,
  ExtractedDiagram,
  F8HighlightEntry,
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
  TreeNode,
  WorkspaceDiscovery,
  WorkspaceFsEvent,
} from "@/types/emde";
import {
  applySelectedHunksFallback,
  buildSymbolPeekFallback,
  checkAnchorsFallback,
  collectEnumConstantsFallback,
  collectMacrosFallback,
  computeDiffFallback,
  computeStructLayoutsFallback,
  evaluateMacroFallback,
  findInactiveRegionsFallback,
  findIncludeFallback,
  findSymbolFallback,
  listSymbolsFallback,
} from "./phase2Fallback";
import { parseIncludeSymbolName } from "@/utils/includeTarget";
import { DEMO_WORKSPACE_JSON, isTauriRuntime, mockBackend } from "./mockBackend";

export { isTauriRuntime, mockBackend };

function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(cmd, args);
}

export const bridge = {
  async openWorkspaceDialog(): Promise<string | null> {
    if (!isTauriRuntime()) {
      return mockBackend.root;
    }
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({ directory: true, multiple: false, title: "打开工作区目录" });
    return typeof selected === "string" ? selected : null;
  },

  async openWorkspace(path: string): Promise<WorkspaceDiscovery> {
    if (!isTauriRuntime()) {
      if (path !== mockBackend.root) throw new Error("工作区不存在");
      return mockBackend.getDiscovery();
    }
    const discovery = await invokeTauri<WorkspaceDiscovery>("open_workspace", { path });
    projectRequests.clear();
    syntaxRequests.clear();
    return discovery;
  },

  async initWorkspaceDir(): Promise<WorkspaceDiscovery> {
    if (!isTauriRuntime()) {
      if (!mockBackend.files.has(".emde/workspace.json")) {
        mockBackend.files.set(".emde/workspace.json", DEMO_WORKSPACE_JSON);
      }
      return mockBackend.getDiscovery();
    }
    return invokeTauri<WorkspaceDiscovery>("init_workspace_dir");
  },

  async listWorkspaceTree(): Promise<TreeNode[]> {
    if (!isTauriRuntime()) {
      return mockBackend.listTree();
    }
    return invokeTauri<TreeNode[]>("list_workspace_tree");
  },

  async readMarkdownFile(relPath: string): Promise<string> {
    if (!isTauriRuntime()) {
      const content = mockBackend.files.get(relPath);
      if (content === undefined) throw new Error(`File not found: ${relPath}`);
      return content;
    }
    return invokeTauri<string>("read_markdown_file", { path: relPath });
  },

  async writeMarkdownFile(relPath: string, content: string): Promise<void> {
    if (!isTauriRuntime()) {
      const prev = mockBackend.files.get(relPath);
      if (prev !== undefined) mockBackend.recordSnapshot(relPath, prev, "save");
      mockBackend.files.set(relPath, content);
      mockBackend.saveDocuments();
      mockBackend.mtimes.set(relPath, Date.now());
      mockBackend.recordSnapshot(relPath, content, "save");
      return;
    }
    return invokeTauri<void>("write_markdown_file", { path: relPath, content });
  },

  async createMarkdownFile(relPath: string, initialContent: string): Promise<string> {
    if (!isTauriRuntime()) {
      mockBackend.files.set(relPath, initialContent);
      mockBackend.saveDocuments();
      mockBackend.mtimes.set(relPath, Date.now());
      return `${mockBackend.root}/${relPath}`;
    }
    return invokeTauri<string>("create_markdown_file", {
      relPath,
      initialContent,
    });
  },

  async createDir(relPath: string): Promise<void> {
    const clean = relPath.replace(/^\/+|\/+$/g, "");
    if (!isTauriRuntime()) {
      if (mockBackend.dirs.has(clean)) throw new Error(`目录已存在：${clean}`);
      mockBackend.dirs.add(clean);
      return;
    }
    return invokeTauri<void>("create_workspace_dir", { relPath: clean });
  },

  async renameEntry(oldRelPath: string, newRelPath: string): Promise<void> {
    const oldClean = oldRelPath.replace(/^\/+|\/+$/g, "");
    const newClean = newRelPath.replace(/^\/+|\/+$/g, "");
    if (!isTauriRuntime()) {
      if (mockBackend.files.has(oldClean)) {
        if (mockBackend.files.has(newClean)) throw new Error(`目标已存在：${newClean}`);
        const content = mockBackend.files.get(oldClean)!;
        mockBackend.files.delete(oldClean);
        mockBackend.files.set(newClean, content);
        mockBackend.saveDocuments();
        mockBackend.mtimes.set(newClean, Date.now());
        return;
      }
      const prefix = `${oldClean}/`;
      const updates: Array<[string, string]> = [];
      for (const k of mockBackend.files.keys()) {
        if (k.startsWith(prefix)) {
          updates.push([k, `${newClean}/${k.slice(prefix.length)}`]);
        }
      }
      for (const [k, nk] of updates) {
        const v = mockBackend.files.get(k)!;
        mockBackend.files.delete(k);
        mockBackend.files.set(nk, v);
      }
      const nextDirs = new Set<string>();
      for (const d of mockBackend.dirs) {
        if (d === oldClean) nextDirs.add(newClean);
        else if (d.startsWith(prefix)) nextDirs.add(`${newClean}/${d.slice(prefix.length)}`);
        else nextDirs.add(d);
      }
      nextDirs.add(newClean);
      mockBackend.dirs = nextDirs;
      mockBackend.saveDocuments();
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
      mockBackend.files.delete(clean);
      mockBackend.mtimes.delete(clean);
      mockBackend.dirs.delete(clean);
      const prefix = `${clean}/`;
      for (const k of Array.from(mockBackend.files.keys())) {
        if (k.startsWith(prefix)) {
          mockBackend.files.delete(k);
          mockBackend.mtimes.delete(k);
        }
      }
      for (const d of Array.from(mockBackend.dirs)) {
        if (d.startsWith(prefix)) mockBackend.dirs.delete(d);
      }
      mockBackend.saveDocuments();
      return;
    }
    return invokeTauri<void>("delete_workspace_entry", { relPath: clean });
  },

  async statFile(relPath: string): Promise<{ exists: boolean; mtimeMs: number; size: number }> {
    if (!isTauriRuntime()) {
      const content = mockBackend.files.get(relPath);
      if (content === undefined) return { exists: false, mtimeMs: 0, size: 0 };
      return {
        exists: true,
        mtimeMs: mockBackend.mtimes.get(relPath) ?? 0,
        size: content.length,
      };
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
      const id = Date.now().toString(36);
      const fileName = `paste_${id}.${ext || "png"}`;
      const rel = `.emde/assets/${fileName}`;
      mockBackend.binaryAssets.set(rel, `data:image/${ext || "png"};base64,${base64Data}`);
      const markdownPath = mockBackend.relativeFrom(currentDocPath, rel);
      return {
        absPath: `${mockBackend.root}/${rel}`,
        markdownPath,
        fileName,
      };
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
      const slug =
        title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 32) || "diagram";
      const hash = Math.abs(
        Array.from(htmlContent).reduce((acc, c) => (acc * 31 + c.charCodeAt(0)) | 0, 7)
      )
        .toString(16)
        .slice(0, 6);
      const stem = `${slug}_${hash}`;
      const htmlFileName = `${stem}.emde.html`;
      const pngFileName = `${stem}.png`;
      const htmlRel = `.emde/diagrams/${htmlFileName}`;
      const pngRel = `.emde/diagrams/${pngFileName}`;
      mockBackend.files.set(htmlRel, htmlContent);
      mockBackend.binaryAssets.set(
        pngRel,
        pngBase64
          ? pngBase64.startsWith("data:")
            ? pngBase64
            : `data:image/png;base64,${pngBase64}`
          : "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
      );
      const relPng = mockBackend.relativeFrom(currentDocPath, pngRel);
      const safeAlt = title.trim() || stem;
      return {
        htmlAbsPath: `${mockBackend.root}/${htmlRel}`,
        pngAbsPath: `${mockBackend.root}/${pngRel}`,
        htmlFileName,
        pngFileName,
        markdownImageRef: `![${safeAlt}](${relPng}#emde=${htmlFileName})`,
      };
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
      const fromSibling = mockBackend.resolveRelative(
        currentDocPath,
        pngSrc.replace(/[^/]+$/, emdeParam)
      );
      if (mockBackend.files.has(fromSibling)) {
        return mockBackend.files.get(fromSibling)!;
      }
      const fallback = `.emde/diagrams/${emdeParam}`;
      if (mockBackend.files.has(fallback)) {
        return mockBackend.files.get(fallback)!;
      }
      throw new Error(`Diagram not found: ${emdeParam}`);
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

  async getCodeFolds(language: string, code: string, current?: () => boolean): Promise<FoldRange[]> {
    if (!isTauriRuntime()) {
      return [];
    }
    return syntaxRequests.run(JSON.stringify(["get_code_folds", language, code]),
      () => invokeTauri<FoldRange[]>("get_code_folds", { language, code }),
      rows => rows.length * 96, current);
  },

  async runProofreadScan(
    currentDocPath: string | null,
    markdown: string
  ): Promise<ProofreadIssue[]> {
    if (!isTauriRuntime()) {
      return mockBackend.proofread(currentDocPath, markdown);
    }
    return invokeTauri<ProofreadIssue[]>("run_proofread_scan", {
      currentDocPath,
      markdown,
    });
  },

  async loadF8Highlights(docKey: string): Promise<F8HighlightEntry[]> {
    if (!isTauriRuntime()) {
      const mem = mockBackend.f8Store.get(docKey);
      if (mem) return mem;
      try {
        const raw = localStorage.getItem(`emde:f8:${docKey}`);
        return raw ? (JSON.parse(raw) as F8HighlightEntry[]) : [];
      } catch {
        return [];
      }
    }
    return invokeTauri<F8HighlightEntry[]>("load_f8_highlights", { docKey });
  },

  async saveF8Highlights(docKey: string, entries: F8HighlightEntry[]): Promise<void> {
    if (!isTauriRuntime()) {
      mockBackend.f8Store.set(docKey, entries);
      try {
        localStorage.setItem(`emde:f8:${docKey}`, JSON.stringify(entries));
      } catch {
        // ignore storage quota
      }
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
    const rel = mockBackend.resolveRelative(currentDocPath, clean);
    if (!isTauriRuntime()) {
      const bin = mockBackend.binaryAssets.get(rel);
      if (bin) return bin;
      const textAsset = mockBackend.files.get(rel);
      if (textAsset && rel.toLowerCase().endsWith(".svg")) {
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(textAsset)}`;
      }
      return clean;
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
      return checkAnchorsFallback(mockBackend.files, markdown);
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
      return computeDiffFallback(oldText, newText, contextLines);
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
      return applySelectedHunksFallback(baseText, incomingText, acceptedHunkIds, contextLines);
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
      return mockBackend.recordSnapshot(docKey, content, reason);
    }
    return invokeTauri<HistoryEntry | null>("record_doc_snapshot", {
      docKey,
      content,
      reason,
    });
  },

  async listDocSnapshots(docKey: string): Promise<HistoryEntry[]> {
    if (!isTauriRuntime()) {
      return (mockBackend.snapshots.get(docKey) ?? []).map((x) => x.entry);
    }
    return invokeTauri<HistoryEntry[]>("list_doc_snapshots", { docKey });
  },

  async readDocSnapshot(docKey: string, snapshotId: string): Promise<string> {
    if (!isTauriRuntime()) {
      const hit = (mockBackend.snapshots.get(docKey) ?? []).find((x) => x.entry.id === snapshotId);
      if (!hit) throw new Error(`Snapshot not found: ${snapshotId}`);
      return hit.content;
    }
    return invokeTauri<string>("read_doc_snapshot", { docKey, snapshotId });
  },

  async ensureCodeProject(): Promise<ProjectCompileInfo> {
    if (!isTauriRuntime()) {
      const cfg = mockBackend.getDiscovery().config;
      const extraDefines: Array<[string, string]> = (cfg.code?.extraArgs ?? [])
        .filter((a) => a.startsWith("-D"))
        .map((a) => {
          const t = a.slice(2);
          const idx = t.indexOf("=");
          return idx >= 0 ? [t.slice(0, idx), t.slice(idx + 1)] : [t, "1"];
        });
      return {
        sourceKind: "keil_uvprojx",
        ideProjectPath: "firmware/MDK-ARM/demo.uvprojx",
        compileCommandsPath: ".emde/cache/compile_commands.json",
        compatHeaderPath: ".emde/cache/compat_macros.h",
        targetTriple: "arm-none-eabi",
        defines: [["USE_HAL_DRIVER", "1"], ["STM32F407xx", "1"], ...extraDefines],
        includeDirs: ["firmware/Core/Inc"],
        fileCount: 1,
        regenerated: false,
      };
    }
    return invokeTauri<ProjectCompileInfo>("ensure_code_project");
  },

  async getCodeEngineStatus(): Promise<ClangdStatus> {
    if (!isTauriRuntime()) {
      return {
        available: false,
        running: false,
        binaryPath: null,
        mode: "static-fallback",
        message: "Tree-sitter 静态语义引擎（Web 预览）",
      };
    }
    return invokeTauri<ClangdStatus>("get_code_engine_status");
  },

  async analyzeCodeSemantics(params: {
    relPath?: string;
    code: string;
    language: string;
    abi?: AbiSpec;
    allowClangd?: boolean;
  }, current?: () => boolean): Promise<CodeSemanticsResult> {
    if (!isTauriRuntime()) {
      const langL = params.language.trim().toLowerCase();
      if (!["c", "cpp", "c++", "h", "hpp"].includes(langL)) {
        return { inactiveRegions: [], structLayouts: [], engineMode: "static-fallback" };
      }
      const proj = await this.ensureCodeProject();
      // Local defines take effect in source order, including #ifndef header guards.
      const defs = collectMacrosFallback(mockBackend.files, proj.defines, params.relPath ? undefined : params.code);
      if (params.relPath) {
        for (const [name, def] of defs) {
          if (def.sourceFile === params.relPath) defs.delete(name);
        }
      }
      const abi: AbiSpec = params.abi ?? { pointerBits: 32, endian: "little", pack: null };
      return {
        inactiveRegions: findInactiveRegionsFallback(params.code, defs),
        structLayouts: computeStructLayoutsFallback(params.code, abi),
        engineMode: "static-fallback",
      };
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
    const result = await projectRequests.run(JSON.stringify(["analyze_code_semantics", args]),
      () => invokeTauri<CodeSemanticsResult>("analyze_code_semantics", args), undefined, current);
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
      const proj = await this.ensureCodeProject();
      const files = params.relPath
        ? new Map([[params.relPath, params.code] as const, ...[...mockBackend.files].filter(([path]) => path !== params.relPath)])
        : mockBackend.files;
      const inc = parseIncludeSymbolName(params.symbolName);
      if (inc) {
        const hit = findIncludeFallback(files, inc.path, params.symbolName.trim(), {
          currentFile: params.relPath ?? params.anchorSrc ?? null,
          includeDirs: proj.includeDirs,
        });
        return {
          definition: hit?.definition ?? null,
          macroEval: null,
          hoverText: null,
          peek: hit?.peek ?? null,
        };
      }
      const defs = collectMacrosFallback(mockBackend.files, proj.defines, params.code);
      let macroEval = evaluateMacroFallback(params.symbolName, defs);
      if (!macroEval) {
        const enums = collectEnumConstantsFallback(mockBackend.files, defs, params.code);
        if (enums.has(params.symbolName)) {
          macroEval = evaluateMacroFallback(params.symbolName, new Map([...defs, ...enums]));
        }
      }
      const definition = findSymbolFallback(files, params.symbolName, params.code);
      const abi: AbiSpec = params.abi ?? { pointerBits: 32, endian: "little", pack: null };
      const peek = buildSymbolPeekFallback(
        params.symbolName,
        definition,
        macroEval,
        files,
        abi,
        params.code
      );
      return { definition, macroEval, hoverText: null, peek };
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
    const result = await projectRequests.run(JSON.stringify(["lookup_code_symbol", args]),
      () => invokeTauri<SymbolLookupResult>("lookup_code_symbol", args));
    if (params.allowClangd && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("emde:engine-status-dirty"));
    }
    return result;
  },

  async findCodeReferences({ symbol, origin }: ReferenceQuery): Promise<ReferenceHit[]> {
    if (isTauriRuntime()) return invokeTauri<ReferenceHit[]>("find_code_references", { symbol, origin: origin ?? null });
    const hits: ReferenceHit[] = [];
    for (const [path, code] of mockBackend.files) {
      if (cLanguage.test(path.split(".").pop() ?? "")) hits.push(...scanReferences(path, code, symbol));
    }
    return hits;
  },

  async listWorkspaceSymbols(): Promise<SymbolSummary[]> {
    if (!isTauriRuntime()) {
      return listSymbolsFallback(mockBackend.files);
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
      mockBackend.fsListeners.add(listener);
      return () => {
        mockBackend.fsListeners.delete(listener);
      };
    }
    const unlisten = await listen<WorkspaceFsEvent>("emde:fs-change", (ev) => {
      listener(ev.payload);
    });
    return unlisten;
  },
};

