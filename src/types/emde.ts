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
  category:
    | "broken_link"
    | "large_html"
    | "source_anchor"
    | "source_drift"
    | "hw_hex"
    | "hw_reg"
    | "hw_annotation";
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
  svdRegister?: SvdLookupHit | null;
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
      autoOpen?: boolean;
      analysis?: HexAnalysisResult | null;
      selectionOffset?: number;
      selectionLength?: number;
      selectionInfo?: HexSelectionInspection | null;
      overrides?: HexAnalysisOverrides;
      onPreviewOverrides?: (next: HexAnalysisOverrides) => void;
      onWriteHeader?: (next: HexAnalysisOverrides) => void;
    }
  | {
      kind: "svd";
      peripheral: string;
      register?: string;
      address?: string;
      resetValue?: string;
      autoOpen?: boolean;
      hit?: SvdLookupHit | null;
      chips?: SvdChipSummary[];
      peripherals?: SvdPeripheralSummary[];
      onSelectRegister?: (query: string) => void;
      onSelectChip?: (chipId: string) => void;
      onMountSvd?: () => void;
    }
  | {
      kind: "annotation";
      pos: number;
      src: string;
      annFile: string;
      layerCount?: number;
      autoOpen?: boolean;
      loaded?: LoadedAnnotationSidecar | null;
      selectedItemId?: string | null;
      onSelectItem?: (id: string | null) => void;
      onUpdateDoc?: (doc: AnnotationDocument) => void;
      onOpenStudio?: () => void;
      onOpenLinkSymbol?: (symbol: string) => void;
      onOpenLinkReg?: (reg: string) => void;
    }
  | {
      kind: "pdf";
      pos?: number;
      src: string;
      docPath: string | null;
      title?: string;
      page: number;
      rect?: [number, number, number, number] | null;
      autoOpen?: boolean;
      onUpdateCrop?: (page: number, rect: [number, number, number, number] | null) => void;
    }
  | {
      kind: "eda";
      designator?: string | null;
      netName?: string | null;
      projectHint?: string | null;
      autoOpen?: boolean;
      onHighlightInViewer?: (designators: string[]) => void;
      onTrackSymbol?: (symbolName: string) => void;
      onFindReferences?: (query: { symbol: string; file?: string }) => void;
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

/* ==================== Phase 3.1: Byte-Stream (hex / hexdiff) ==================== */

export type EndiannessMode = "little" | "big";

export interface BindDirective {
  structName: string;
  fromFile?: string | null;
  endian?: EndiannessMode | null;
  packed?: boolean | null;
}

export interface VerifyDirective {
  algorithm: string;
  range: string;
  target?: string | null;
  endian?: EndiannessMode | null;
  customWidth?: number | null;
  customPoly?: number | null;
  customInit?: number | null;
  customRefin?: boolean | null;
  customRefout?: boolean | null;
  customXorout?: number | null;
}

export interface FileDirective {
  path: string;
  offset?: number | null;
  length?: number | null;
}

export interface HexDirectives {
  bind?: BindDirective | null;
  fieldsDsl?: string | null;
  verifies: VerifyDirective[];
  endian?: EndiannessMode | null;
  file?: FileDirective | null;
  leftFile?: string | null;
  rightFile?: string | null;
  offset?: number | null;
  length?: number | null;
  label?: string | null;
}

export interface AddressSegment {
  startAddr: number;
  bytes: number[];
}

export type HexFieldKind =
  | "scalar"
  | "float"
  | "fixedPoint"
  | "array"
  | "bitfield"
  | "group"
  | "padding"
  | "bytes";

export interface HexFieldNode {
  id: string;
  name: string;
  typeLabel: string;
  kind: HexFieldKind;
  byteStart: number;
  byteEnd: number;
  bitOffset?: number | null;
  bitWidth?: number | null;
  colorIndex: number;
  displayValue: string;
  hexValue?: string | null;
  rawInt?: number | null;
  truncated: boolean;
  children: HexFieldNode[];
}

export type VerifyStatus = "pass" | "fail" | "computedOnly" | "error";

export interface VerifyResult {
  algorithm: string;
  status: VerifyStatus;
  widthBits: number;
  rangeStart: number;
  rangeEnd: number;
  targetStart?: number | null;
  targetEnd?: number | null;
  computed: number;
  computedHex: string;
  expected?: number | null;
  expectedHex?: string | null;
  message?: string | null;
}

export type HexSourceKind = "inline" | "externalBinary" | "intelHex";

export interface HexAnalysisOverrides {
  endian?: EndiannessMode;
  verifyAlgorithm?: string;
  verifyRange?: string;
  verifyTarget?: string;
  verifyEndian?: EndiannessMode;
  structName?: string;
  packed?: boolean;
}

export interface HexAnalysisResult {
  sourceKind: HexSourceKind;
  label?: string | null;
  directives: HexDirectives;
  endian: EndiannessMode;
  baseAddress: number;
  totalBytes: number;
  inlineBytes?: number[] | null;
  binaryHandle?: string | null;
  fileOffset: number;
  segments?: AddressSegment[];
  boundStructName?: string | null;
  fields: HexFieldNode[];
  verifications: VerifyResult[];
  warnings: string[];
}

export interface QFormatReadout {
  label: string;
  fracBits: number;
  value: number;
  formatted: string;
}

export interface HexSelectionInspection {
  offset: number;
  length: number;
  endian: EndiannessMode;
  hexBytes: string;
  binaryBits: string;
  u8Val?: number | null;
  i8Val?: number | null;
  u16Val?: number | null;
  i16Val?: number | null;
  u32Val?: number | null;
  i32Val?: number | null;
  u64Val?: string | null;
  i64Val?: string | null;
  f32Val?: string | null;
  f64Val?: string | null;
  qFormats: QFormatReadout[];
  asciiPreview: string;
}

export type HexDiffMode = "realignedBytes" | "intelHexAddress";
export type HexDiffCellKind = "equal" | "modified" | "added" | "removed" | "empty";

export interface HexDiffCell {
  left?: number | null;
  right?: number | null;
  kind: HexDiffCellKind;
}

export interface HexDiffRow {
  rowIndex: number;
  address: number;
  leftOffset?: number | null;
  rightOffset?: number | null;
  hasDiff: boolean;
  cells: HexDiffCell[];
}

export interface HexDiffStats {
  leftBytes: number;
  rightBytes: number;
  equalBytes: number;
  modifiedBytes: number;
  addedBytes: number;
  removedBytes: number;
  diffRowIndices: number[];
  truncated: boolean;
}

export interface HexDiffResult {
  mode: HexDiffMode;
  leftLabel: string;
  rightLabel: string;
  hasCustomLabels?: boolean;
  stats: HexDiffStats;
  rows: HexDiffRow[];
  warnings: string[];
}

/* ==================== Phase 3.2: SVD & Register Views (reg / regdiff) ==================== */

export type SvdAccess = "readOnly" | "writeOnly" | "readWrite" | "writeOnce" | "readWriteOnce";

export interface SvdEnumValue {
  name: string;
  value: number;
  description?: string | null;
}

export interface SvdField {
  name: string;
  bitOffset: number;
  bitWidth: number;
  description?: string | null;
  access?: SvdAccess | null;
  enumeratedValues: SvdEnumValue[];
}

export interface SvdRegister {
  name: string;
  peripheral: string;
  description?: string | null;
  addressOffset: number;
  absoluteAddress: number;
  sizeBits: number;
  resetValue: number;
  access: SvdAccess;
  fields: SvdField[];
}

export interface SvdChipSummary {
  id: string;
  chipName: string;
  sourcePath: string;
  relPath: string;
  peripheralCount: number;
  registerCount: number;
  isActive: boolean;
}

export interface SvdPeripheralSummary {
  name: string;
  groupName?: string | null;
  baseAddress: string;
  registerNames: string[];
}

export interface SvdLookupHit {
  chipId: string;
  chipName: string;
  peripheral: string;
  peripheralBase: number;
  register: SvdRegister;
  addressHex: string;
  resetHex: string;
  siblingRegisters?: string[];
}

export interface DecodedBitField {
  name: string;
  bitOffset: number;
  bitWidth: number;
  value: number;
  valueHex: string;
  resetValue?: number | null;
  changedFromReset: boolean;
  access: SvdAccess;
  description?: string | null;
  enumLabel?: string | null;
  enumDescription?: string | null;
  enumeratedValues: SvdEnumValue[];
}

export interface DecodedRegisterEntry {
  query: string;
  peripheral?: string | null;
  registerName: string;
  chipName?: string | null;
  addressHex?: string | null;
  description?: string | null;
  sizeBits: number;
  value: number;
  valueHex: string;
  resetValue?: number | null;
  resetHex?: string | null;
  access: SvdAccess;
  fromSvd: boolean;
  fields: DecodedBitField[];
  warnings: string[];
}

export interface RegBlockResult {
  svdHint?: string | null;
  entries: DecodedRegisterEntry[];
  warnings: string[];
}

export interface RegDiffField {
  name: string;
  bitOffset: number;
  bitWidth: number;
  expectValue: number;
  actualValue: number;
  expectHex: string;
  actualHex: string;
  expectEnum?: string | null;
  actualEnum?: string | null;
  changed: boolean;
  access: SvdAccess;
  description?: string | null;
}

export interface RegDiffResult {
  query: string;
  peripheral?: string | null;
  registerName: string;
  chipName?: string | null;
  addressHex?: string | null;
  description?: string | null;
  sizeBits: number;
  expectValue: number;
  actualValue: number;
  diffMask: number;
  expectHex: string;
  actualHex: string;
  diffHex: string;
  fromSvd: boolean;
  changedBitCount: number;
  fields: RegDiffField[];
  warnings: string[];
}

/* ==================== Phase 3.3: Layered Annotation & Agent Rules ==================== */

export type AnnotationKind = "box" | "arrow" | "highlight" | "callout";

export interface AnnotationLinks {
  symbol?: string | null;
  reg?: string | null;
  net?: string | null;
}

export interface AnnotationItem {
  id: string;
  type: AnnotationKind;
  rect?: [number, number, number, number] | null;
  from?: [number, number] | null;
  to?: [number, number] | null;
  point?: [number, number] | null;
  number?: number | null;
  color: string;
  label: string;
  note?: string | null;
  links?: AnnotationLinks | null;
}

export interface AnnotationDocument {
  schemaVersion: string;
  baseImage: string;
  baseHash: string;
  annotations: AnnotationItem[];
}

export interface LoadedAnnotationSidecar {
  annAbsPath: string;
  annRelPath: string;
  pngRelPath: string;
  baseImageAbsPath: string;
  baseImageRelPath: string;
  baseHashDrifted: boolean;
  currentBaseHash?: string | null;
  doc: AnnotationDocument;
}

export interface CreatedAnnotationSidecar {
  annFileName: string;
  pngRelToDoc: string;
  markdownSrc: string;
  loaded: LoadedAnnotationSidecar;
}

export type AgentRuleTarget = "agentsMd" | "claudeMd" | "cursorRule";

export interface AgentRuleWriteResult {
  relPath: string;
  absPath: string;
  updatedExisting: boolean;
}

export interface ExportHtmlResult {
  outputPath: string;
  bytesWritten: number;
  warnings: string[];
}

/* ==================== Phase 4.1: MemMap & Engineering Calc ==================== */

export interface MemRegionResult {
  index: number;
  name: string;
  start: number;
  end: number;
  startHex: string;
  endHexInclusive: string;
  offset: number;
  size: number;
  sizeLabel: string;
  used?: number | null;
  usedLabel?: string | null;
  usedPct?: number | null;
  sharePct: number;
  access?: string | null;
  note?: string | null;
  colorSlot: number;
  hasOverlap: boolean;
  hasOverflow: boolean;
  hasUnderflow: boolean;
  warnings: string[];
}

export interface MemOverlap {
  regionA: string;
  regionB: string;
  start: number;
  end: number;
  startHex: string;
  endHexInclusive: string;
  bytes: number;
  bytesLabel: string;
}

export interface MemBarSegment {
  kind: "region" | "gap" | "overlap" | "overflow" | string;
  label: string;
  regionIndex?: number | null;
  colorSlot?: number | null;
  start: number;
  end: number;
  startHex: string;
  endHexInclusive: string;
  size: number;
  sizeLabel: string;
  sharePct: number;
  usedPct?: number | null;
}

export interface MemMapResult {
  title?: string | null;
  bank?: string | null;
  origin: number;
  originHex: string;
  total: number;
  totalLabel: string;
  endHexInclusive: string;
  allocatedBytes: number;
  allocatedLabel: string;
  freeBytes: number;
  freeLabel: string;
  utilizationPct: number;
  regions: MemRegionResult[];
  segments: MemBarSegment[];
  overlaps: MemOverlap[];
  warnings: string[];
  errors: string[];
}

export type CalcOverrideValue = number | string;

export interface CalcRangeHint {
  min: number;
  max: number;
  step: number;
}

export interface CalcRowResult {
  line: number;
  kind: "input" | "derived" | "expr" | "assert" | string;
  name?: string | null;
  expression: string;
  value?: number | null;
  formatted: string;
  unit?: string | null;
  hexValue?: string | null;
  note?: string | null;
  range?: CalcRangeHint | null;
  editable: boolean;
  overridden: boolean;
  assertPassed?: boolean | null;
  assertDetail?: string | null;
  assertTarget?: string | null;
  assertCondition?: string | null;
  error?: string | null;
}

export interface CalcBlockResult {
  title?: string | null;
  rows: CalcRowResult[];
  assertionsTotal: number;
  assertionsPassed: number;
  errors: string[];
}

/* ==================== Phase 4.3 & 4.4: EasyEDA Netlist & Cross-Search ==================== */

export interface EdaSheetSummary {
  id: string;
  title: string;
  docType: string;
}

export interface EdaPinConnection {
  pinNumber: string;
  pinName: string;
  netName?: string | null;
}

export interface EdaComponent {
  designator: string;
  value: string;
  deviceName: string;
  footprint: string;
  manufacturerPart?: string | null;
  supplierPart?: string | null;
  sheetTitle?: string | null;
  x?: number | null;
  y?: number | null;
  pins: EdaPinConnection[];
}

export interface EdaNetEndpoint {
  designator: string;
  pinNumber: string;
  pinName: string;
}

export interface EdaNet {
  name: string;
  endpoints: EdaNetEndpoint[];
}

export interface EdaProjectSummary {
  id: string;
  name: string;
  format: string;
  relPath: string;
  sheetCount: number;
  componentCount: number;
  netCount: number;
  active: boolean;
}

export interface EdaComponentHit {
  projectId: string;
  projectName: string;
  projectRelPath: string;
  component: EdaComponent;
}

export interface EdaNetHit {
  projectId: string;
  projectName: string;
  projectRelPath: string;
  net: EdaNet;
}

export interface EdaSearchHit {
  kind: "component" | "net" | string;
  name: string;
  detail: string;
  projectId: string;
  projectRelPath: string;
  sheetTitle?: string | null;
}

export interface EdaComponentSummary {
  designator: string;
  value: string;
  deviceName: string;
  footprint: string;
  manufacturerPart?: string | null;
  sheetTitle?: string | null;
  pinCount: number;
}

export interface EdaNetSummary {
  name: string;
  endpointCount: number;
  previewEndpoints: string[];
}

export interface EdaProjectOverview {
  id: string;
  name: string;
  format: string;
  relPath: string;
  sheets: EdaSheetSummary[];
  components: EdaComponentSummary[];
  nets: EdaNetSummary[];
  projects: EdaProjectSummary[];
}

export interface SvdRegisterSearchHit {
  chipId: string;
  chipName: string;
  peripheral: string;
  registerName: string;
  query: string;
  addressHex: string;
  description?: string | null;
}
