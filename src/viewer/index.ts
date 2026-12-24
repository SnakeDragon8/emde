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
