import { highlightCLikeWithInlineAsm } from "@/utils/syntaxHighlight";
import {
  navigableCodeLanguage,
  scanReferences,
  type ReferenceHit,
  type ReferenceQuery,
} from "./references";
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
import { isAsmLocalLabel } from "@/utils/asmLdShared";
import { DEMO_WORKSPACE_JSON, mockBackend } from "./mockBackend";

export interface WorkspaceBundle {
  discovery: WorkspaceDiscovery;
  tree: TreeNode[];
  files: Record<string, string>;
}

/**
 * Web-preview & Playwright fallback backend — dynamically imported ONLY when `!isTauriRuntime()`,
 * keeping ~96 KB of demo fixtures and JS fallback analyzers completely out of Tauri desktop cold start.
 */
export const webBridge = {
  openWorkspaceDialog(): string | null {
    return mockBackend.root;
  },

  openWorkspace(path: string): WorkspaceDiscovery {
    if (path !== mockBackend.root) throw new Error("工作区不存在");
    return mockBackend.getDiscovery();
  },

  openWorkspaceBundle(path: string, tabPaths: string[]): WorkspaceBundle {
    const discovery = this.openWorkspace(path);
    const tree = mockBackend.listTree();
    const files: Record<string, string> = {};
    for (const rel of tabPaths) {
      const text = mockBackend.files.get(rel);
      if (text !== undefined) files[rel] = text;
    }
    return { discovery, tree, files };
  },

  initWorkspaceDir(): WorkspaceDiscovery {
    if (!mockBackend.files.has(".emde/workspace.json")) {
      mockBackend.files.set(".emde/workspace.json", DEMO_WORKSPACE_JSON);
    }
    return mockBackend.getDiscovery();
  },

  listWorkspaceTree(): TreeNode[] {
    return mockBackend.listTree();
  },

  readMarkdownFile(relPath: string): string {
    const content = mockBackend.files.get(relPath);
    if (content === undefined) throw new Error(`File not found: ${relPath}`);
    return content;
  },

  writeMarkdownFile(relPath: string, content: string): void {
    const prev = mockBackend.files.get(relPath);
    if (prev !== undefined) mockBackend.recordSnapshot(relPath, prev, "save");
    mockBackend.files.set(relPath, content);
    mockBackend.saveDocuments();
    mockBackend.mtimes.set(relPath, Date.now());
    mockBackend.recordSnapshot(relPath, content, "save");
  },

  createMarkdownFile(relPath: string, initialContent: string): string {
    mockBackend.files.set(relPath, initialContent);
    mockBackend.saveDocuments();
    mockBackend.mtimes.set(relPath, Date.now());
    return `${mockBackend.root}/${relPath}`;
  },

  createDir(clean: string): void {
    if (mockBackend.dirs.has(clean)) throw new Error(`目录已存在：${clean}`);
    mockBackend.dirs.add(clean);
  },

  renameEntry(oldClean: string, newClean: string): void {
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
  },

  deleteEntry(clean: string): void {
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
  },

  statFile(relPath: string): { exists: boolean; mtimeMs: number; size: number } {
    const content = mockBackend.files.get(relPath);
    if (content === undefined) return { exists: false, mtimeMs: 0, size: 0 };
    return {
      exists: true,
      mtimeMs: mockBackend.mtimes.get(relPath) ?? 0,
      size: content.length,
    };
  },

  savePastedAsset(currentDocPath: string | null, ext: string, base64Data: string): SavedAsset {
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
  },

  extractHtmlDiagram(
    currentDocPath: string | null,
    title: string,
    htmlContent: string,
    pngBase64?: string | null
  ): ExtractedDiagram {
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
  },

  readDiagramSource(currentDocPath: string | null, pngSrc: string, emdeParam: string): string {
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
  },

  highlightMarkdownFences(fences: FenceHighlightRequest[]): HighlightSpan[] {
    const all: HighlightSpan[] = [];
    for (const f of fences) {
      if (!/^(?:c|h|cpp|c\+\+|cc|cxx|hpp|hh|hxx)$/i.test(f.language.trim())) continue;
      const spans = highlightCLikeWithInlineAsm(f.language, f.code);
      for (const s of spans) {
        all.push({
          startByte: s.startByte + f.byteOffset,
          endByte: s.endByte + f.byteOffset,
          kind: s.kind,
          ...(s.role ? { role: s.role } : {}),
        });
      }
    }
    all.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
    return all;
  },

  analyzeCodeSyntax(): { spans: HighlightSpan[]; folds: FoldRange[] } {
    return { spans: [], folds: [] };
  },

  runProofreadScan(currentDocPath: string | null, markdown: string): ProofreadIssue[] {
    return mockBackend.proofread(currentDocPath, markdown);
  },

  loadF8Highlights(docKey: string): F8HighlightEntry[] {
    const mem = mockBackend.f8Store.get(docKey);
    if (mem) return mem;
    try {
      const raw = localStorage.getItem(`emde:f8:${docKey}`);
      return raw ? (JSON.parse(raw) as F8HighlightEntry[]) : [];
    } catch {
      return [];
    }
  },

  saveF8Highlights(docKey: string, entries: F8HighlightEntry[]): void {
    mockBackend.f8Store.set(docKey, entries);
    try {
      localStorage.setItem(`emde:f8:${docKey}`, JSON.stringify(entries));
    } catch {
      // ignore storage quota
    }
  },

  resolveAssetUrl(rel: string, clean: string): string {
    const bin = mockBackend.binaryAssets.get(rel);
    if (bin) return bin;
    const textAsset = mockBackend.files.get(rel);
    if (textAsset && rel.toLowerCase().endsWith(".svg")) {
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(textAsset)}`;
    }
    return clean;
  },

  checkDocAnchors(markdown: string): AnchorCheckResult[] {
    return checkAnchorsFallback(mockBackend.files, markdown);
  },

  computeTextDiff(oldText: string, newText: string, contextLines: number): TextDiffResult {
    return computeDiffFallback(oldText, newText, contextLines);
  },

  applyTextHunks(
    baseText: string,
    incomingText: string,
    acceptedHunkIds: string[],
    contextLines: number
  ): string {
    return applySelectedHunksFallback(baseText, incomingText, acceptedHunkIds, contextLines);
  },

  recordDocSnapshot(docKey: string, content: string, reason: string): HistoryEntry | null {
    return mockBackend.recordSnapshot(docKey, content, reason);
  },

  listDocSnapshots(docKey: string): HistoryEntry[] {
    return (mockBackend.snapshots.get(docKey) ?? []).map((x) => x.entry);
  },

  readDocSnapshot(docKey: string, snapshotId: string): string {
    const hit = (mockBackend.snapshots.get(docKey) ?? []).find((x) => x.entry.id === snapshotId);
    if (!hit) throw new Error(`Snapshot not found: ${snapshotId}`);
    return hit.content;
  },

  ensureCodeProject(): ProjectCompileInfo {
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
      defines: [
        ["USE_HAL_DRIVER", "1"],
        ["STM32F407xx", "1"],
        ...extraDefines,
      ],
      includeDirs: ["firmware/Core/Inc"],
      fileCount: 1,
      regenerated: false,
    };
  },

  getCodeEngineStatus(): ClangdStatus {
    return {
      available: false,
      running: false,
      binaryPath: null,
      mode: "static-fallback",
      message: "Tree-sitter 静态语义引擎（Web 预览）",
    };
  },

  analyzeCodeSemantics(params: {
    relPath?: string;
    code: string;
    language: string;
    abi?: AbiSpec;
    allowClangd?: boolean;
  }): CodeSemanticsResult {
    const langL = params.language.trim().toLowerCase();
    if (!["c", "cpp", "c++", "h", "hpp"].includes(langL)) {
      return { inactiveRegions: [], structLayouts: [], engineMode: "static-fallback" };
    }
    const proj = this.ensureCodeProject();
    const defs = collectMacrosFallback(
      mockBackend.files,
      proj.defines,
      params.relPath ? undefined : params.code
    );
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
  },

  lookupCodeSymbol(params: {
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
  }): SymbolLookupResult {
    const proj = this.ensureCodeProject();
    const files = params.relPath
      ? new Map([
          [params.relPath, params.code] as const,
          ...[...mockBackend.files].filter(([path]) => path !== params.relPath),
        ])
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
    const definition = findSymbolFallback(
      files,
      params.symbolName,
      params.code,
      params.language,
      params.relPath ?? params.anchorSrc ?? null
    );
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
  },

  findCodeReferences({ symbol, origin }: ReferenceQuery): ReferenceHit[] {
    if (isAsmLocalLabel(symbol)) {
      if (!origin?.path) return [];
      const code = mockBackend.files.get(origin.path);
      return code ? scanReferences(origin.path, code, symbol) : [];
    }
    const hits: ReferenceHit[] = [];
    for (const [path, code] of mockBackend.files) {
      if (navigableCodeLanguage.test(path.split(".").pop() ?? "")) {
        hits.push(...scanReferences(path, code, symbol));
      }
    }
    return hits;
  },

  listWorkspaceSymbols(): SymbolSummary[] {
    return listSymbolsFallback(mockBackend.files);
  },

  onWorkspaceFsChange(listener: (ev: WorkspaceFsEvent) => void): () => void {
    mockBackend.fsListeners.add(listener);
    return () => {
      mockBackend.fsListeners.delete(listener);
    };
  },
};
