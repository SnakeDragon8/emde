import { Plugin, PluginKey } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { emdeSchema } from "./schema";

export interface SmartPasteCallbacks {
  onPasteImage: (file: File) => Promise<string | null>;
  onLargeHtmlPasted: (pos: number, lang: "html" | "svg", content: string, lineCount: number) => void;
  onHexDumpPasted: (pos: number, rawText: string) => void;
}

export const smartPasteKey = new PluginKey("emde-smart-paste");

export function detectHtmlOrSvg(text: string): "html" | "svg" | null {
  const trimmed = text.trim();
  if (trimmed.length < 24) return null;
  if (/^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
    return "html";
  }
  if (/^<svg[\s>]/i.test(trimmed) && /<\/svg>\s*$/i.test(trimmed)) {
    return "svg";
  }
  if (/<(div|section|style|canvas|svg|script)\b[^>]*>/i.test(trimmed) && /<\/[a-z]+>\s*$/i.test(trimmed)) {
    return "html";
  }
  return null;
}

export function detectHexDump(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 40) return false;
  // Matches >= 16 bytes of hex separated by whitespace, commas, or colons
  const tokens = trimmed
    .replace(/[{}\[\]]/g, " ")
    .split(/[\s,:;]+/)
    .filter(Boolean);
  if (tokens.length < 16) return false;
  const hexCount = tokens.filter((t) => /^(0x)?[0-9a-fA-F]{2}$/.test(t)).length;
  return hexCount / tokens.length >= 0.88;
}

/**
 * Non-modal smart paste router:
 * - Image clipboard -> saves into `.emde/assets/` and inserts relative markdown image
 * - Complete HTML/SVG -> inserts as ```html live / ```svg live; if > 80 lines, emits non-modal extract toast
 * - Large contiguous hex dump -> inserts raw text + non-modal toast offering conversion to ```hex block
 */
export function createSmartPastePlugin(callbacks: SmartPasteCallbacks): Plugin {
  return new Plugin({
    key: smartPasteKey,
    props: {
      handlePaste(view: EditorView, event: ClipboardEvent) {
        const dt = event.clipboardData;
        if (!dt) return false;

        // 1. Check image files first
        const items = Array.from(dt.items || []);
        const imageItem = items.find((it) => it.type.startsWith("image/"));
        if (imageItem) {
          const file = imageItem.getAsFile();
          if (file) {
            event.preventDefault();
            void callbacks.onPasteImage(file).then((markdownPath) => {
              if (!markdownPath || view.isDestroyed) return;
              const imgNode = emdeSchema.nodes.image.create({
                src: markdownPath,
                alt: file.name.replace(/\.[^.]+$/, "") || "pasted-image",
              });
              const tr = view.state.tr.replaceSelectionWith(imgNode);
              view.dispatch(tr.scrollIntoView());
            });
            return true;
          }
        }

        // Ignore smart wrapping if pasting directly inside an existing code_block
        if (view.state.selection.$from.parent.type === emdeSchema.nodes.code_block) {
          return false;
        }

        const text = dt.getData("text/plain");
        if (!text) return false;

        // 2. Complete HTML / SVG document from web AI
        const htmlKind = detectHtmlOrSvg(text);
        if (htmlKind) {
          event.preventDefault();
          const info = `${htmlKind} live`;
          const trimmed = text.trim();
          const codeNode = emdeSchema.nodes.code_block.create(
            {
              language: htmlKind,
              info,
              fence: "```",
              live: true,
            },
            emdeSchema.text(trimmed)
          );
          const oldFrom = view.state.selection.from;
          const tr = view.state.tr.replaceSelectionWith(codeNode);
          let insertPos: number | null = null;
          const searchFrom = Math.max(0, Math.min(oldFrom, tr.selection.from) - 2);
          const searchTo = Math.min(tr.doc.content.size, tr.selection.to + codeNode.nodeSize + 2);
          tr.doc.nodesBetween(searchFrom, searchTo, (node, pos) => {
            if (insertPos !== null) return false;
            if (
              node === codeNode ||
              (node.type === emdeSchema.nodes.code_block &&
                node.attrs.language === htmlKind &&
                node.textContent === trimmed)
            ) {
              insertPos = pos;
              return false;
            }
          });
          view.dispatch(tr.scrollIntoView());

          const lineCount = trimmed.split(/\r?\n/).length;
          if (lineCount > 80 && insertPos !== null) {
            callbacks.onLargeHtmlPasted(insertPos, htmlKind, trimmed, lineCount);
          }
          return true;
        }

        // 3. Large contiguous hex byte dump
        if (detectHexDump(text)) {
          event.preventDefault();
          const insertPos = view.state.selection.from;
          view.dispatch(view.state.tr.insertText(text).scrollIntoView());
          callbacks.onHexDumpPasted(insertPos, text.trim());
          return true;
        }

        return false;
      },
    },
  });
}
