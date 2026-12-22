import {
  EditorState,
  RangeSet,
  StateEffect,
  StateField,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutterLineClass,
} from "@codemirror/view";
import { findWholeWordRanges } from "@/editor/pmLineFocus";

export interface CodeBlockFocusSpec {
  /** 1-based line inside this CodeMirror document. */
  line: number;
  symbol?: string;
  flash: boolean;
  flashSeq: number;
  persistent: boolean;
}

export const setCodeBlockFocusEffect = StateEffect.define<CodeBlockFocusSpec | null>();

class CodeBlockFocusGutterMarker extends GutterMarker {
  elementClass = "is-focus-lno";
}

const focusGutterMarker = new CodeBlockFocusGutterMarker();

function buildDecorations(
  state: EditorState,
  spec: CodeBlockFocusSpec | null
): { decos: DecorationSet; gutter: RangeSet<GutterMarker> } {
  if (!spec || state.doc.lines === 0) {
    return { decos: Decoration.none, gutter: RangeSet.empty };
  }
  const clamped = Math.max(1, Math.min(spec.line, state.doc.lines));
  const lineInfo = state.doc.line(clamped);
  const flashCls = spec.flash
    ? spec.flashSeq % 2 === 0
      ? " is-focus-flash"
      : " is-focus-flash-alt"
    : "";
  const lineCls = spec.persistent
    ? `is-focus-line${flashCls}`
    : "emde-jump-flash";

  const ranges: ReturnType<Decoration["range"]>[] = [
    Decoration.line({
      class: lineCls,
      attributes: {
        "data-target-line": "true",
        "data-focus-seq": String(spec.flashSeq),
      },
    }).range(lineInfo.from),
  ];

  const symbol = spec.symbol?.trim();
  if (symbol && spec.persistent) {
    for (const m of findWholeWordRanges(lineInfo.text, symbol)) {
      ranges.push(
        Decoration.mark({
          class: "emde-ctx-focus-symbol",
          attributes: { "data-focus-symbol": "true" },
        }).range(lineInfo.from + m.start, lineInfo.from + m.end)
      );
    }
  }

  return {
    decos: Decoration.set(ranges, true),
    gutter: spec.persistent ? RangeSet.of([focusGutterMarker.range(lineInfo.from)]) : RangeSet.empty,
  };
}

const codeBlockFocusField = StateField.define<{
  spec: CodeBlockFocusSpec | null;
  decos: DecorationSet;
  gutter: RangeSet<GutterMarker>;
}>({
  create: () => ({ spec: null, decos: Decoration.none, gutter: RangeSet.empty }),
  update(value, tr) {
    let spec = value.spec;
    let changed = false;
    for (const eff of tr.effects) {
      if (eff.is(setCodeBlockFocusEffect)) {
        spec = eff.value;
        changed = true;
      }
    }
    if (tr.docChanged && spec) {
      changed = true;
    }
    if (!changed) return value;
    const built = buildDecorations(tr.state, spec);
    return { spec, decos: built.decos, gutter: built.gutter };
  },
  provide: (field) => [
    EditorView.decorations.from(field, (v) => v.decos),
    gutterLineClass.from(field, (v) => v.gutter),
  ],
});

export function createCodeBlockFocusExtension(): Extension {
  return codeBlockFocusField;
}
