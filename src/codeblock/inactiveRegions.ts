import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { InactiveRegion } from "@/types/emde";

export const setInactiveRegionsEffect = StateEffect.define<InactiveRegion[]>();

const inactiveLineDeco = Decoration.line({ class: "emde-inactive-line" });

export function createInactiveRegionsExtension() {
  return StateField.define<DecorationSet>({
    create() {
      return Decoration.none;
    },
    update(decos, tr) {
      let next = decos.map(tr.changes);
      for (const eff of tr.effects) {
        if (eff.is(setInactiveRegionsEffect)) {
          const ranges: Array<ReturnType<typeof inactiveLineDeco.range>> = [];
          const doc = tr.state.doc;
          for (const reg of eff.value) {
            const start = Math.max(1, reg.startLine);
            const end = Math.min(doc.lines, reg.endLine);
            for (let ln = start; ln <= end; ln++) {
              const line = doc.line(ln);
              ranges.push(inactiveLineDeco.range(line.from));
            }
          }
          next = Decoration.set(ranges, true);
        }
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}
