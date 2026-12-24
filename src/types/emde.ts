export type ViewMode = "write" | "read" | "proofread";
export type EditorMode = "wysiwyg" | "source";
export type ThemeMode = "light" | "dark" | "sepia";
export type ReadingFontPreset = "sans" | "serif" | "mono";
export type InputStateMode = "en" | "zh" | "caps";
export type CaretMode = "insert" | "overtype";

export interface InputMethodState {
  mode: InputStateMode;
  capsLock: boolean;
  imeChinese: boolean;
  hkl?: number;
  openStatus?: number;
  convMode?: number;
}
export type ReadingWidth = "standard" | "wide" | "full";

export type ContextMenuIconId =
  | "cut"
  | "copy"
  | "paste"
  | "delete"
  | "select-all"
  | "edit"
  | "file-plus"
  | "folder-plus"
  | "folder-open"
  | "close"
  | "printer"
  | "save"
  | "bold"
  | "italic"
  | "code"
  | "link"
  | "quote"
  | "ordered-list"
  | "bullet-list"
  | "task-list";

export interface ContextMenuIconButton {
  id: string;
  label: string;
  shortcut?: string;
  icon: ContextMenuIconId;
  active?: boolean;
  disabled?: boolean;
  danger?: boolean;
  run: () => void;
}

export interface ContextMenuAction {
  kind?: "item";
  id: string;
  label: string;
  shortcut?: string;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  submenu?: ContextMenuEntry[];
  run?: () => void;
}

export interface ContextMenuIconRow {
  kind: "icon-row";
  id: string;
  columns?: number;
  dividerBefore?: boolean;
  buttons: ContextMenuIconButton[];
}

export type ContextMenuEntry = ContextMenuAction | ContextMenuIconRow;

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuEntry[];
}

export interface WorkspaceConfig {
  schemaVersion: string;
  projectRoot?: string | null;
  code?: {
    compileCommands?: string | null;
    ideProject?: string | null;
    extraArgs?: string[];
    defaultHeaders?: string[];
  } | null;
  hardware?: {
    svdPaths?: string[];
    edaProjects?: string[];
    netlists?: string[];
    datasheetsDir?: string | null;
    defaultAbi?: {
      pointerBits: number;
      endian: string;
    } | null;
  } | null;
  toolchain?: {
    compiler?: string | null;
    flags?: string[];
  } | null;
}

export interface WorkspaceDiscovery {
  workspaceRoot: string;
  configPath?: string | null;
  hasConfig: boolean;
  config: WorkspaceConfig;
}

export interface TreeNode {
  name: string;
  path: string;
  relPath: string;
  isDir: boolean;
  children: TreeNode[];
}

export interface OutlineItem {
  id: string;
  level: number;
  text: string;
  pos: number;
}

export type SyntaxNavRole = "symbol" | "include" | "number";

export interface HighlightSpan {
  startByte: number;
  endByte: number;
  kind: string;
  role?: SyntaxNavRole;
}

export interface FenceHighlightRequest {
  language: string;
  code: string;
  byteOffset: number;
  anchorSrc?: string;
  anchorStartLine?: number;
}

export interface FoldRange {
  startLine: number;
  endLine: number;
  kind: string;
}

export interface ProofreadIssue {
  id: string;
  severity: "error" | "warning" | "info";
  category: "broken_link" | "large_html" | "source_anchor" | "source_drift";
  line: number;
  title: string;
  detail: string;
}

/* ==================== Phase 2: Drift, Diff, History & Code Semantics ==================== */

export interface DiffLine {
  kind: "equal" | "insert" | "delete";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffHunk {
  id: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: DiffLine[];
}

export interface TextDiffResult {
  identical: boolean;
  added: number;
  removed: number;
  hunks: DiffHunk[];
}

export interface AnchorCheckResult {
  anchorLine: number;
  codeStartLine: number;
  src: string;
  resolvedPath: string | null;
  locatorKind: "symbol" | "region" | "lines";
  locatorValue: string;
  locatorLabel: string;
  status: "synced" | "drifted" | "missing_file" | "missing_anchor";
  docHash: string;
  recordedHash: string | null;
  liveHash: string | null;
  docCode: string;
  liveCode: string | null;
  liveStartLine: number | null;
  liveEndLine: number | null;
  diff: TextDiffResult | null;
  updatedComment: string | null;
}

export interface HistoryEntry {
  id: string;
  docKey: string;
  timestamp: string;
  reason: string;
  sizeBytes: number;
  lineCount: number;
  contentHash: string;
  preview: string;
}

export interface WorkspaceFsEvent {
  docPaths: string[];
  sourcePaths: string[];
  hardwarePaths?: string[];
  sidecarPaths?: string[];
  configChanged: boolean;
  ideProjectChanged?: boolean;
}

export interface ProjectCompileInfo {
  sourceKind: "compile_commands" | "keil_uvprojx" | "iar_ewp" | "auto_directory" | "none";
  ideProjectPath: string | null;
  compileCommandsPath: string | null;
  compatHeaderPath: string | null;
  targetTriple: string;
  defines: Array<[string, string]>;
  includeDirs: string[];
  systemIncludeDirs?: string[];
  fileCount: number;
  regenerated: boolean;
}

export interface ClangdStatus {
  available: boolean;
  running: boolean;
  binaryPath: string | null;
  mode: "clangd" | "static-fallback";
  message: string;
}

export interface ContextLine {
  lineNo: number;
  text: string;
  highlight: boolean;
}

export type SymbolOrigin =
  | { kind: "workspaceFile"; relPath: string }
  | { kind: "currentSnippet" }
  | { kind: "currentDocument" }
  | { kind: "sysinc"; header: string }
  | { kind: "toolchain"; header: string }
  | { kind: "cliDefine" }
  | { kind: "macroVirtual" };

export interface SymbolLocation {
  name: string;
  kind: string;
  origin: SymbolOrigin;
  filePath: string;
  relPath: string;
  startLine: number;
  endLine: number;
  signature: string;
  contextLines: ContextLine[];
  sourceEngine: "clangd" | "tree-sitter";
  language?: string;
}

export interface SymbolSummary {
  name: string;
  kind: string;
  relPath: string;
  line: number;
  signature: string;
}

export interface MacroEvalResult {
  name: string;
  rawBody: string;
  expanded: string;
  numericValue: number | null;
  hexValue: string | null;
  origin: SymbolOrigin;
  sourceFile: string | null;
  sourceLine: number | null;
}

export interface InactiveRegion {
  startLine: number;
  endLine: number;
  condition: string;
}

export interface StructFieldLayout {
  name: string;
  typeName: string;
  offset: number;
  size: number;
  align: number;
  isPadding: boolean;
  arrayLen: number | null;
  bitWidth: number | null;
  bitOffset: number | null;
}

export interface StructLayout {
  name: string;
  totalSize: number;
  alignment: number;
  paddingBytes: number;
  abiLabel: string;
  packedDetected: boolean;
  fields: StructFieldLayout[];
}

export interface AbiSpec {
  pointerBits: 32 | 64;
  endian: "little" | "big";
  pack: number | null;
}

export interface CodeSemanticsResult {
  inactiveRegions: InactiveRegion[];
  structLayouts: StructLayout[];
  engineMode: "clangd" | "static-fallback";
}

export interface PeekFieldRow {
  offset: string;
  typeName: string;
  name: string;
  isPadding?: boolean;
}

export interface SymbolPeekInfo {
  kind: string;
  signature: string;
  scopeLabel?: string | null;
  metaRight?: string | null;
  metaTone?: "muted" | "accent" | "warn" | null;
  subType?: string | null;
  docComment?: string | null;
  numericValue?: number | null;
  numericRaw?: string | null;
  language?: string | null;
  structFields?: PeekFieldRow[] | null;
  structFieldsOmitted?: number | null;
}

export interface SymbolLookupResult {
  definition: SymbolLocation | null;
  macroEval: MacroEvalResult | null;
  hoverText: string | null;
  peek?: SymbolPeekInfo | null;
}

export interface F8HighlightEntry {
  term: string;
  colorIndex: number;
}

export interface SavedAsset {
  absPath: string;
  markdownPath: string;
  fileName: string;
}

export interface ExtractedDiagram {
  htmlAbsPath: string;
  pngAbsPath: string;
  htmlFileName: string;
  pngFileName: string;
  markdownImageRef: string;
}

export interface OpenTab {
  id: string;
  relPath: string;
  name: string;
  content: string;
  savedContent: string;
  dirty: boolean;
  /** Canonical absolute file path when opened outside the active workspace. */
  externalPath?: string;
  /** True for `Ctrl+N` scratchpad tabs that have not been saved to disk yet. */
  isUntitled?: boolean;
}

export interface LaunchTarget {
  kind: "file" | "dir";
  absPath: string;
  parentDir: string;
  projectRoot: string | null;
  name: string;
}

export interface WindowsIntegrationStatus {
  supported: boolean;
  exePath: string;
  fileAssocRegistered: boolean;
  contextMenuRegistered: boolean;
  cliPathRegistered: boolean;
  defaultMdProgId: string;
  defaultMdLabel: string;
  isDefaultMd: boolean;
}

export type InspectorSelection =
  | { kind: "none" }
  | {
      kind: "code";
      pos: number;
      language: string;
      info: string;
      lineCount: number;
      code: string;
      sourceAnchor?: string;
    }
  | {
      kind: "diagram";
      pos: number;
      title: string;
      pngSrc: string;
      emdeFile: string;
      isInline: boolean;
      lineCount: number;
    }
  | {
      kind: "image";
      pos: number;
      alt: string;
      src: string;
    }
  | {
      kind: "hex";
      pos: number;
      label: string;
      byteLength: number;
      offset?: number;
      structName?: string;
    }
  | {
      kind: "svd";
      peripheral: string;
      register?: string;
      address?: string;
      resetValue?: string;
    }
  | {
      kind: "annotation";
      pos: number;
      src: string;
      annFile: string;
      layerCount?: number;
    };

export interface ToastItem {
  id: string;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  tone?: "info" | "success" | "warning";
  dismissOnUndo?: boolean;
}

export interface HwIndexUpdatedEvent {
  epoch: number;
  svdCount: number;
  peripheralCount: number;
  edaLoaded: boolean;
}

export interface EngineLogEntry {
  id: string;
  time: string;
  source: string;
  message: string;
}
