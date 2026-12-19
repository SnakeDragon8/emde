import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, keymap } from "@codemirror/view";
import type { F8HighlightEntry } from "@/types/emde";

export const F8_PALETTE_SIZE = 6;

export const setF8HighlightsEffect = StateEffect.define<F8HighlightEntry[]>();

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildF8Decorations(docText: string, entries: F8HighlightEntry[]): DecorationSet {
  if (!entries.length || !docText) return Decoration.none;
  const ranges: Array<{ from: number; to: number; colorIndex: number }> = [];

  for (const entry of entries) {
    if (!entry.term) continue;
    const isWord = /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.term);
    const pattern = isWord
      ? new RegExp(`\\b${escapeRegex(entry.term)}\\b`, "g")
      : new RegExp(escapeRegex(entry.term), "g");
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(docText)) !== null) {
      if (m[0].length === 0) break;
      ranges.push({
        from: m.index,
        to: m.index + m[0].length,
        colorIndex: entry.colorIndex % F8_PALETTE_SIZE,
      });
    }
  }

  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder: ReturnType<Decoration["range"]>[] = [];
  let lastEnd = -1;
  for (const r of ranges) {
    if (r.from >= lastEnd) {
      builder.push(
        Decoration.mark({
          class: `emde-f8-mark emde-f8-color-${r.colorIndex}`,
        }).range(r.from, r.to)
      );
      lastEnd = r.to;
    }
  }
  return Decoration.set(builder);
}

export function extractTermAtSelection(view: EditorView): string | null {
  const { from, to } = view.state.selection.main;
  if (to > from) {
    const sel = view.state.sliceDoc(from, to).trim();
    if (sel.length > 0 && !sel.includes("\n") && sel.length <= 64) {
      return sel;
    }
  }
  const docLen = view.state.doc.length;
  const word =
    view.state.wordAt(from) ||
    (from > 0 ? view.state.wordAt(from - 1) : null) ||
    (from < docLen ? view.state.wordAt(from + 1) : null);
  if (!word) return null;
  const text = view.state.sliceDoc(word.from, word.to).trim();
  return text.length > 0 ? text : null;
}

export function createF8HighlightExtension(
  initialEntries: F8HighlightEntry[],
  onToggleTerm: (term: string, clearOnly: boolean) => void
): Extension {
  const field = StateField.define<{ entries: F8HighlightEntry[]; decos: DecorationSet }>({
    create(state) {
      return {
        entries: initialEntries,
        decos: initialEntries.length ? buildF8Decorations(state.doc.toString(), initialEntries) : Decoration.none,
      };
    },
    update(value, tr) {
      let entries = value.entries;
      let dirty = tr.docChanged;
      for (const eff of tr.effects) {
        if (eff.is(setF8HighlightsEffect)) {
          entries = eff.value;
          dirty = true;
        }
      }
      if (!dirty || (!entries.length && !value.entries.length)) return value;
      if (!entries.length) return { entries, decos: Decoration.none };
      return {
        entries,
        decos: buildF8Decorations(tr.state.doc.toString(), entries),
      };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
  });

  const keys = keymap.of([
    {
      key: "F8",
      run(view) {
        const term = extractTermAtSelection(view);
        if (!term) return false;
        onToggleTerm(term, false);
        return true;
      },
    },
    {
      key: "Shift-F8",
      run(view) {
        const term = extractTermAtSelection(view);
        if (!term) return false;
        onToggleTerm(term, true);
        return true;
      },
    },
  ]);

  return [field, keys];
}
