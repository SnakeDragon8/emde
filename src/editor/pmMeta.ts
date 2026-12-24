import type { Node as PMNode } from "prosemirror-model";
import type { OutlineItem } from "@/types/emde";
import { emdeSchema } from "./schema";

export const META_AUTO_OPEN_LANG_PICKER = "emdeAutoOpenLangPicker";
export const META_AUTO_FOCUS_CODE = "emdeAutoFocusCode";
export const META_AUTO_OPEN_EDIT = "emdeAutoOpenEdit";

export function extractOutline(doc: PMNode): OutlineItem[] {
  const items: OutlineItem[] = [];
  let idx = 0;
  doc.descendants((node, pos) => {
    if (node.type === emdeSchema.nodes.heading) {
      items.push({
        id: `h-${idx++}-${pos}`,
        level: Number(node.attrs.level) || 1,
        text: node.textContent.trim() || "—",
        pos,
      });
      return false;
    }
    return !node.isTextblock;
  });
  return items;
}
