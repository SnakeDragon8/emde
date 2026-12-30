/**
 * EMDE Pure Read-Only Viewer Layer (Phase 3.4 Single-File Interactive HTML Export Boundary)
 *
 * Architectural contract (enforced by `tests/unit/viewerIsolation.test.ts`):
 * - ZERO transitive imports of `@tauri-apps/*` or `@/services/bridge`
 * - ZERO transitive imports of ProseMirror (`prosemirror-*`) or CodeMirror (`@codemirror/*`)
 * - Pure React components & deterministic engineering formatting/highlighting utilities
 *   shared identically between the desktop RightInspector and standalone read-only HTML exports.
 */

export {
  MacroBitCard,
  type MacroBitCardProps,
  type MacroBitCardTearOffPayload,
} from "@/layout/inspector/MacroBitCard";

export {
  StructLayoutPane,
  buildStructFieldMenu,
  type StructFieldMenuOptions,
  type StructLayoutPaneProps,
} from "@/layout/inspector/StructLayoutPane";

export {
  HexViewer,
  formatClosedOffset,
  type HexInspectTarget,
  type HexViewerProps,
} from "./hex/HexViewer";
export { HexDiffViewer, type HexDiffViewerProps } from "./hex/HexDiffViewer";
export {
  HexMatrixCanvas,
  fieldColorCss,
  type ByteFieldSpan,
  type HexAnchorRect,
  type HexCanvasInspectPayload,
  type HexMatrixCanvasProps,
} from "./hex/HexMatrixCanvas";
export { rewriteHexBlockHeader } from "./hex/hexHeaderRewrite";
export {
  RegViewer,
  type RegAnchorRect,
  type RegNumericTarget,
  type RegViewerProps,
} from "./reg/RegViewer";
export { RegDiffViewer, type RegDiffViewerProps } from "./reg/RegDiffViewer";
export {
  formatFieldMaskC,
  formatRegHexValue,
  formatRegisterAssignmentC,
  rewriteRegBlockValue,
} from "./reg/regRewrite";
export {
  LayeredAnnotationCanvas,
  type LayeredAnnotationCanvasProps,
} from "./annotation/LayeredAnnotationCanvas";
export {
  ANNOTATION_COLOR_PRESETS,
  clampAnnCoord,
  compositeAnnotatedPng,
  nextAnnotationId,
  nextCalloutNumber,
} from "./annotation/annotationComposite";
export { WaveDromViewer, type WaveDromViewerProps } from "./wavedrom/WaveDromViewer";
export {
  parseRelaxedWaveJson,
  renderWaveDromSvg,
  type WaveDromDoc,
} from "./wavedrom/renderWaveDrom";
export { MemMapViewer, type MemMapViewerProps } from "./memmap/MemMapViewer";
export { CalcViewer, type CalcViewerProps } from "./calc/CalcViewer";
export { rewriteCalcSourceOverrides } from "./calc/calcRewrite";

export {
  buildNumericLiteralPeek,
  computeIeee754,
  decodeIeee754F32Bits,
  encodeSuperscriptInt,
  findNumberAtOffset,
  formatBitMaskHint,
  formatCleanFloatDecimal,
  formatNumberRadices,
  formatScientificReadout,
  formatSetBitsSummary,
  formatSiPrefix,
  inferNumericFormatOptions,
  parseNumericLiteral,
  resolveMacroBigInt,
  resolvePeekRadices,
  type AnchorBox,
  type FormatRadixOptions,
  type FormattedRadices,
  type Ieee754Info,
  type ParsedNumber,
  type RadixKind,
} from "@/codeblock/numericFormat";

export {
  renderHighlightedCodeInto,
  syntaxKindToClass,
  tokenizeCodeLine,
  type SyntaxToken,
  type SyntaxTokenKind,
} from "@/utils/syntaxHighlight";

export {
  RAINBOW_LEVELS,
  scanBracketGuides,
  type BracketGuideAnalysis,
  type BracketToken,
  type ScopeGuide,
} from "@/utils/bracketGuides";

export {
  isAsciiDiagramBlock,
  isAsciiDiagramLang,
  measureAsciiDiagramColumns,
} from "@/utils/asciiDiagram";

export type {
  AbiSpec,
  MacroEvalResult,
  StructFieldLayout,
  StructLayout,
  SymbolPeekInfo,
} from "@/types/emde";
