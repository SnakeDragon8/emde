import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { asciiDiagramSpanClass, scanAsciiDiagramLineSpans } from "@/utils/asciiDiagram";

const MARK_CACHE: Record<string, Decoration> = {
  "emde-dg-cjk": Decoration.mark({ class: "emde-dg-cjk" }),
  "emde-dg-blk-full": Decoration.mark({ class: "emde-dg-blk-full" }),
  "emde-dg-blk-dark": Decoration.mark({ class: "emde-dg-blk-dark" }),
  "emde-dg-blk-mid": Decoration.mark({ class: "emde-dg-blk-mid" }),
  "emde-dg-blk-track": Decoration.mark({ class: "emde-dg-blk-track" }),
};

function buildDiagramDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  const visitedLines = new Set<number>();

  for (const { from, to } of view.visibleRanges) {
    const startLine = doc.lineAt(from).number;
    const endLine = doc.lineAt(to).number;
    for (let ln = startLine; ln <= endLine; ln++) {
      if (visitedLines.has(ln)) continue;
      visitedLines.add(ln);
      const lineObj = doc.line(ln);
      if (!lineObj.text) continue;
      const spans = scanAsciiDiagramLineSpans(lineObj.text);
      for (const sp of spans) {
        const cls = asciiDiagramSpanClass(sp.kind);
        builder.add(lineObj.from + sp.from, lineObj.from + sp.to, MARK_CACHE[cls]);
      }
    }
  }

  return builder.finish();
}

/**
 * Lightweight CodeMirror 6 extension activated ONLY for detected Character Diagrams:
 * - Centers 96%-scaled CJK/fullwidth runs inside exact `2ch` (`1.20em`) cells (<0.1px drift)
 * - Paints seamless, theme-contrasted geometric bars over `█▓▒░` progress bars & waveforms
 * Never mutates document text, preserving native cursor, selection, and verbatim Ctrl+C copy.
 */
export function createAsciiDiagramExtension(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildDiagramDecorations(view);
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = buildDiagramDecorations(update.view);
        }
      }
    },
    {
      decorations: (v) => v.decorations,
    }
  );
}
