import { Schema, type MarkSpec, type NodeSpec } from "prosemirror-model";
import { isSourceAnchorComment } from "@/utils/anchorComment";

export type CalloutKind = "note" | "tip" | "important" | "warning" | "caution";

export const CALLOUT_LABELS: Record<CalloutKind, string> = {
  note: "说明 · NOTE",
  tip: "提示 · TIP",
  important: "重要 · IMPORTANT",
  warning: "注意 · WARNING",
  caution: "警告 · CAUTION",
};

export function normalizeCalloutKind(raw: string | null | undefined): CalloutKind | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (
    lower === "note" ||
    lower === "tip" ||
    lower === "important" ||
    lower === "warning" ||
    lower === "caution"
  ) {
    return lower;
  }
  return null;
}

const blockMetaAttrs = {
  rawId: { default: null as number | null },
};

const nodes: Record<string, NodeSpec> = {
  doc: {
    content: "block+",
  },
  frontmatter: {
    group: "block",
    atom: true,
    selectable: true,
    attrs: {
      content: { default: "" },
      ...blockMetaAttrs,
    },
    parseDOM: [
      {
        tag: "pre[data-emde-frontmatter]",
        preserveWhitespace: "full",
        getAttrs(dom) {
          return { content: (dom as HTMLElement).textContent ?? "" };
        },
      },
    ],
    toDOM(node) {
      return [
        "pre",
        { "data-emde-frontmatter": "true", class: "emde-frontmatter" },
        node.attrs.content,
      ];
    },
  },
  html_comment: {
    group: "block",
    atom: true,
    selectable: true,
    attrs: {
      content: { default: "" },
      ...blockMetaAttrs,
    },
    parseDOM: [
      {
        tag: "div[data-emde-comment]",
        getAttrs(dom) {
          return { content: (dom as HTMLElement).textContent ?? "" };
        },
      },
    ],
    toDOM(node) {
      const content = String(node.attrs.content || "");
      const isEmdeSrc = isSourceAnchorComment(content);
      return [
        "div",
        {
          "data-emde-comment": "true",
          class: isEmdeSrc ? "emde-anchor-badge" : "emde-html-comment",
        },
        content,
      ];
    },
  },
  paragraph: {
    content: "inline*",
    group: "block",
    selectable: false,
    attrs: { ...blockMetaAttrs },
    parseDOM: [{ tag: "p" }],
    toDOM() {
      return ["p", 0];
    },
  },
  blockquote: {
    content: "block+",
    group: "block",
    defining: true,
    selectable: false,
    attrs: {
      callout: { default: null as CalloutKind | null },
      ...blockMetaAttrs,
    },
    parseDOM: [
      {
        tag: "blockquote",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          return { callout: normalizeCalloutKind(el.getAttribute("data-callout")) };
        },
      },
    ],
    toDOM(node) {
      const callout = normalizeCalloutKind(node.attrs.callout as string | null);
      if (callout) {
        return [
          "blockquote",
          {
            "data-callout": callout,
            "data-callout-label": CALLOUT_LABELS[callout],
          },
          0,
        ];
      }
      return ["blockquote", 0];
    },
  },
  horizontal_rule: {
    group: "block",
    attrs: { ...blockMetaAttrs },
    parseDOM: [{ tag: "hr" }],
    toDOM() {
      return ["hr"];
    },
  },
  heading: {
    attrs: {
      level: { default: 1 },
      ...blockMetaAttrs,
    },
    content: "inline*",
    group: "block",
    defining: true,
    selectable: false,
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
      tag: `h${level}`,
      attrs: { level },
    })),
    toDOM(node) {
      return [`h${node.attrs.level}`, 0];
    },
  },
  code_block: {
    content: "text*",
    marks: "",
    group: "block",
    code: true,
    defining: true,
    isolating: true,
    attrs: {
      language: { default: "" },
      info: { default: "" },
      fence: { default: "```" },
      live: { default: false },
      ...blockMetaAttrs,
    },
    parseDOM: [
      {
        tag: "pre",
        preserveWhitespace: "full",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          const lang = el.getAttribute("data-language") || "";
          const info = el.getAttribute("data-info") || lang;
          return {
            language: lang,
            info,
            live: /\blive\b/.test(info),
          };
        },
      },
    ],
    toDOM(node) {
      return [
        "pre",
        {
          "data-language": node.attrs.language,
          "data-info": node.attrs.info,
        },
        ["code", 0],
      ];
    },
  },
  math_block: {
    group: "block",
    atom: true,
    selectable: true,
    attrs: {
      latex: { default: "" },
      ...blockMetaAttrs,
    },
    parseDOM: [
      {
        tag: "div[data-emde-math-block]",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          return { latex: el.getAttribute("data-latex") ?? el.textContent ?? "" };
        },
      },
    ],
    toDOM(node) {
      return [
        "div",
        { "data-emde-math-block": "true", "data-latex": node.attrs.latex },
        node.attrs.latex,
      ];
    },
  },
  diagram_embed: {
    group: "block",
    atom: true,
    selectable: true,
    attrs: {
      alt: { default: "" },
      src: { default: "" },
      emdeFile: { default: "" },
      ...blockMetaAttrs,
    },
    parseDOM: [
      {
        tag: "div[data-emde-diagram]",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          return {
            alt: el.getAttribute("data-emde-alt") ?? el.textContent ?? "",
            src: el.getAttribute("data-emde-src") ?? "",
            emdeFile: el.getAttribute("data-emde-file") ?? "",
          };
        },
      },
    ],
    toDOM(node) {
      return [
        "div",
        {
          "data-emde-diagram": "true",
          "data-emde-file": node.attrs.emdeFile,
          "data-emde-src": node.attrs.src,
          "data-emde-alt": node.attrs.alt,
        },
        node.attrs.alt || node.attrs.emdeFile,
      ];
    },
  },
  bullet_list: {
    content: "list_item+",
    group: "block",
    selectable: false,
    attrs: {
      marker: { default: "-" },
      ...blockMetaAttrs,
    },
    parseDOM: [{ tag: "ul" }],
    toDOM() {
      return ["ul", 0];
    },
  },
  ordered_list: {
    content: "list_item+",
    group: "block",
    selectable: false,
    attrs: {
      order: { default: 1 },
      ...blockMetaAttrs,
    },
    parseDOM: [
      {
        tag: "ol",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          return { order: el.hasAttribute("start") ? Number(el.getAttribute("start")) : 1 };
        },
      },
    ],
    toDOM(node) {
      return node.attrs.order === 1 ? ["ol", 0] : ["ol", { start: node.attrs.order }, 0];
    },
  },
  list_item: {
    content: "paragraph block*",
    defining: true,
    selectable: false,
    attrs: {
      checked: { default: null as boolean | null },
    },
    parseDOM: [
      {
        tag: "li",
        getAttrs(dom) {
          const raw = (dom as HTMLElement).getAttribute("data-checked");
          if (raw === "true") return { checked: true };
          if (raw === "false") return { checked: false };
          return { checked: null };
        },
      },
    ],
    toDOM(node) {
      if (typeof node.attrs.checked === "boolean") {
        return [
          "li",
          {
            class: "emde-task-item",
            "data-checked": node.attrs.checked ? "true" : "false",
          },
          0,
        ];
      }
      return ["li", 0];
    },
  },
  table: {
    content: "table_row+",
    group: "block",
    tableRole: "table",
    isolating: true,
    selectable: false,
    attrs: { ...blockMetaAttrs },
    parseDOM: [{ tag: "table" }],
    toDOM() {
      return ["table", ["tbody", 0]];
    },
  },
  table_row: {
    content: "(table_cell | table_header)+",
    tableRole: "row",
    selectable: false,
    parseDOM: [{ tag: "tr" }],
    toDOM() {
      return ["tr", 0];
    },
  },
  table_header: {
    content: "paragraph+",
    tableRole: "header_cell",
    isolating: true,
    selectable: false,
    attrs: {
      colspan: { default: 1 },
      rowspan: { default: 1 },
      colwidth: { default: null },
      align: { default: null as string | null },
    },
    parseDOM: [
      {
        tag: "th",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          const rawAlign = (el.style.textAlign || el.getAttribute("align") || "").toLowerCase();
          const align =
            rawAlign === "left" || rawAlign === "center" || rawAlign === "right" ? rawAlign : null;
          return {
            colspan: Number(el.getAttribute("colspan")) || 1,
            rowspan: Number(el.getAttribute("rowspan")) || 1,
            align,
          };
        },
      },
    ],
    toDOM(node) {
      const attrs: Record<string, string> = {};
      if (node.attrs.align) attrs.style = `text-align:${node.attrs.align}`;
      return ["th", attrs, 0];
    },
  },
  table_cell: {
    content: "paragraph+",
    tableRole: "cell",
    isolating: true,
    selectable: false,
    attrs: {
      colspan: { default: 1 },
      rowspan: { default: 1 },
      colwidth: { default: null },
      align: { default: null as string | null },
    },
    parseDOM: [
      {
        tag: "td",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          const rawAlign = (el.style.textAlign || el.getAttribute("align") || "").toLowerCase();
          const align =
            rawAlign === "left" || rawAlign === "center" || rawAlign === "right" ? rawAlign : null;
          return {
            colspan: Number(el.getAttribute("colspan")) || 1,
            rowspan: Number(el.getAttribute("rowspan")) || 1,
            align,
          };
        },
      },
    ],
    toDOM(node) {
      const attrs: Record<string, string> = {};
      if (node.attrs.align) attrs.style = `text-align:${node.attrs.align}`;
      return ["td", attrs, 0];
    },
  },
  text: {
    group: "inline",
  },
  hard_break: {
    inline: true,
    group: "inline",
    selectable: false,
    attrs: {
      asHtml: { default: false },
    },
    parseDOM: [
      {
        tag: "br",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          return { asHtml: el.getAttribute("data-br-html") === "true" };
        },
      },
    ],
    toDOM(node) {
      return node.attrs.asHtml ? ["br", { "data-br-html": "true" }] : ["br"];
    },
  },
  image: {
    inline: true,
    group: "inline",
    draggable: true,
    attrs: {
      src: {},
      alt: { default: "" },
      title: { default: null as string | null },
    },
    parseDOM: [
      {
        tag: "img[src]",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          return {
            src: el.getAttribute("data-raw-src") || el.getAttribute("src") || "",
            alt: el.getAttribute("alt") || "",
            title: el.getAttribute("title"),
          };
        },
      },
    ],
    toDOM(node) {
      return [
        "img",
        {
          src: node.attrs.src,
          alt: node.attrs.alt,
          title: node.attrs.title || undefined,
          class: "emde-inline-image",
        },
      ];
    },
  },
  math_inline: {
    inline: true,
    group: "inline",
    atom: true,
    selectable: true,
    attrs: {
      latex: { default: "" },
    },
    parseDOM: [
      {
        tag: "span[data-emde-math-inline]",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          return { latex: el.getAttribute("data-latex") ?? el.textContent ?? "" };
        },
      },
    ],
    toDOM(node) {
      return [
        "span",
        { "data-emde-math-inline": "true", "data-latex": node.attrs.latex },
        node.attrs.latex,
      ];
    },
  },
};

const marks: Record<string, MarkSpec> = {
  link: {
    attrs: {
      href: {},
      title: { default: null as string | null },
    },
    inclusive: false,
    parseDOM: [
      {
        tag: "a[href]",
        getAttrs(dom) {
          const el = dom as HTMLElement;
          return {
            href: el.getAttribute("href"),
            title: el.getAttribute("title"),
          };
        },
      },
    ],
    toDOM(node) {
      return ["a", { href: node.attrs.href, title: node.attrs.title || undefined }, 0];
    },
  },
  em: {
    parseDOM: [{ tag: "i" }, { tag: "em" }],
    toDOM() {
      return ["em", 0];
    },
  },
  strong: {
    parseDOM: [{ tag: "strong" }, { tag: "b" }],
    toDOM() {
      return ["strong", 0];
    },
  },
  strike: {
    parseDOM: [{ tag: "s" }, { tag: "del" }],
    toDOM() {
      return ["del", 0];
    },
  },
  highlight: {
    parseDOM: [{ tag: "mark" }],
    toDOM() {
      return ["mark", 0];
    },
  },
  underline: {
    parseDOM: [{ tag: "u" }],
    toDOM() {
      return ["u", 0];
    },
  },
  kbd: {
    parseDOM: [{ tag: "kbd" }],
    toDOM() {
      return ["kbd", 0];
    },
  },
  sub: {
    excludes: "sup",
    parseDOM: [{ tag: "sub" }],
    toDOM() {
      return ["sub", 0];
    },
  },
  sup: {
    excludes: "sub",
    parseDOM: [{ tag: "sup" }],
    toDOM() {
      return ["sup", 0];
    },
  },
  code: {
    parseDOM: [{ tag: "code" }],
    toDOM() {
      return ["code", { class: "emde-inline-code" }, 0];
    },
  },
};

export const emdeSchema = new Schema({ nodes, marks });
