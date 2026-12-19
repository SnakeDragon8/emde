import { Plugin, PluginKey } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

export const imeGuardKey = new PluginKey<{ composing: boolean }>("emde-ime-guard");

/**
 * Chinese / CJK IME composition guard plugin.
 * Tracks DOM compositionstart/compositionend so input rules and live syntax transforms
 * never fire mid-composition and never swallow characters.
 */
export function createImeGuardPlugin(): Plugin {
  return new Plugin({
    key: imeGuardKey,
    state: {
      init: () => ({ composing: false }),
      apply(tr, value) {
        const meta = tr.getMeta(imeGuardKey);
        if (meta && typeof meta.composing === "boolean") {
          return { composing: meta.composing };
        }
        return value;
      },
    },
    props: {
      handleDOMEvents: {
        compositionstart(view: EditorView) {
          view.dispatch(view.state.tr.setMeta(imeGuardKey, { composing: true }));
          return false;
        },
        compositionend(view: EditorView) {
          view.dispatch(view.state.tr.setMeta(imeGuardKey, { composing: false }));
          return false;
        },
      },
    },
  });
}

export function isImeComposing(view: EditorView): boolean {
  const pluginState = imeGuardKey.getState(view.state);
  return Boolean(view.composing || pluginState?.composing);
}
