import type { Mark, Node as PMNode } from "prosemirror-model";
import { emdeSchema, normalizeCalloutKind } from "./schema";

export function serializeBlockFresh(node: PMNode, indent = ""): string {
  switch (node.type.name) {
    case "frontmatter":
      return `---\n${node.attrs.content}\n---`;
    case "html_comment":
      return String(node.attrs.content || "");
    case "paragraph":
      return serializeParagraphLines(node, indent);
    case "heading": {
      const hashes = "#".repeat(Number(node.attrs.level) || 1);
      return `${indent}${hashes} ${serializeInline(node)}`;
    }
    case "horizontal_rule":
      return `${indent}---`;
    case "math_block":
      return `$$\n${node.attrs.latex}\n$$`;
    case "diagram_embed":
      return `![${node.attrs.alt || ""}](${node.attrs.src})`;
    case "code_block": {
      const fenceChar = String(node.attrs.fence || "```").startsWith("~") ? "~" : "`";
      const info = String(node.attrs.info || node.attrs.language || "").trim();
      const body = node.textContent;
      const fenceRe = fenceChar === "~" ? /~+/g : /`+/g;
      let maxRun = 2;
      for (const m of body.matchAll(fenceRe)) {
        if (m[0].length > maxRun) maxRun = m[0].length;
      }
      const fence = fenceChar.repeat(maxRun + 1);
      return `${indent}${fence}${info}\n${body}\n${indent}${fence}`;
    }
    case "blockquote": {
      const innerLines: string[] = [];
      const callout = normalizeCalloutKind(node.attrs.callout as string | null);
      if (callout) {
        innerLines.push(`> [!${callout.toUpperCase()}]`);
      }
      node.forEach((child, _offset, idx) => {
        if (idx > 0) innerLines.push(">");
        const rendered = serializeBlockFresh(child);
        for (const line of rendered.split("\n")) {
          innerLines.push(line ? `> ${line}` : ">");
        }
      });
      return innerLines.map((l) => indent + l).join("\n");
    }
    case "bullet_list": {
      const marker = String(node.attrs.marker || "-");
      const lines: string[] = [];
      node.forEach((item) => {
        lines.push(serializeListItem(item, `${marker} `, indent));
      });
      return lines.join("\n");
    }
    case "ordered_list": {
      let num = Number(node.attrs.order) || 1;
      const lines: string[] = [];
      node.forEach((item) => {
        lines.push(serializeListItem(item, `${num}. `, indent));
        num++;
      });
      return lines.join("\n");
    }
    case "table":
      return serializeTable(node);
    default:
      return node.textContent;
  }
}

function serializeListItem(item: PMNode, prefix: string, indent: string): string {
  const checked = item.attrs.checked as boolean | null;
  const taskPrefix =
    typeof checked === "boolean" ? (checked ? "[x] " : "[ ] ") : "";
  const lines: string[] = [];
  const subIndent = indent + " ".repeat(prefix.length);

  item.forEach((child, _offset, idx) => {
    if (idx === 0) {
      const firstLine =
        child.type.name === "paragraph"
          ? serializeParagraphLines(child, "")
          : serializeInline(child);
      lines.push(`${indent}${prefix}${taskPrefix}${firstLine}`);
    } else {
      lines.push(serializeBlockFresh(child, subIndent));
    }
  });
  return lines.join("\n");
}

function serializeTable(table: PMNode): string {
  const rows: string[][] = [];
  const aligns: (string | null)[] = [];

  table.forEach((row, _off, rowIdx) => {
    const cells: string[] = [];
    row.forEach((cell) => {
      if (rowIdx === 0) aligns.push((cell.attrs.align as string | null) ?? null);
      const cellParts: string[] = [];
      for (let k = 0; k < cell.childCount; k++) {
        cellParts.push(serializeInline(cell.child(k), true));
      }
      cells.push(cellParts.join("<br>"));
    });
    rows.push(cells);
  });

  if (rows.length === 0) return "";
  const colCount = rows[0].length;
  const sep = Array.from({ length: colCount }, (_, i) => {
    const a = aligns[i];
    if (a === "center") return ":---:";
    if (a === "right") return "---:";
    if (a === "left") return ":---";
    return "---";
  });

  const fmtRow = (r: string[]) => `| ${r.join(" | ")} |`;
  return [fmtRow(rows[0]), fmtRow(sep), ...rows.slice(1).map(fmtRow)].join("\n");
}

const INLINE_MARK_ORDER: Record<string, number> = {
  link: 0,
  strike: 1,
  highlight: 2,
  strong: 3,
  em: 4,
  underline: 5,
  kbd: 6,
  sub: 7,
  sup: 8,
};

function orderContainerMarks(marks: readonly Mark[]): Mark[] {
  return marks
    .filter((m) => m.type.name in INLINE_MARK_ORDER)
    .sort((a, b) => INLINE_MARK_ORDER[a.type.name] - INLINE_MARK_ORDER[b.type.name]);
}

function markOpenToken(mark: Mark): string {
  switch (mark.type.name) {
    case "link":
      return "[";
    case "strike":
      return "~~";
    case "highlight":
      return "==";
    case "strong":
      return "**";
    case "em":
      return "*";
    case "underline":
      return "<u>";
    case "kbd":
      return "<kbd>";
    case "sub":
      return "<sub>";
    case "sup":
      return "<sup>";
    default:
      return "";
  }
}

function markCloseToken(mark: Mark): string {
  switch (mark.type.name) {
    case "link": {
      const titlePart = mark.attrs.title ? ` "${mark.attrs.title}"` : "";
      return `](${mark.attrs.href}${titlePart})`;
    }
    case "strike":
      return "~~";
    case "highlight":
      return "==";
    case "strong":
      return "**";
    case "em":
      return "*";
    case "underline":
      return "</u>";
    case "kbd":
      return "</kbd>";
    case "sub":
      return "</sub>";
    case "sup":
      return "</sup>";
    default:
      return "";
  }
}

function formatInlineCode(raw: string, inTableCell: boolean): string {
  // GFM splits table cell pipes before inline code parsing, and unescapes `\|` inside code spans.
  const text = inTableCell ? raw.replace(/\|/g, "\\|") : raw;
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const delim = "`".repeat(maxRun + 1);
  const needsPadding =
    text.startsWith("`") ||
    text.endsWith("`") ||
    (text.length > 0 && text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0);
  return needsPadding ? `${delim} ${text} ${delim}` : `${delim}${text}${delim}`;
}

function escapeLeadingBlockSyntax(line: string): string {
  // Prevent plain paragraph text from accidentally morphing into ATX headings,
  // blockquotes, thematic breaks, or list items on the next Markdown parse.
  if (/^\s{0,3}#{1,6}(?:\s|$)/.test(line)) {
    return line.replace(/^(\s{0,3})(#{1,6})(?=\s|$)/, "$1\\$2");
  }
  if (/^\s{0,3}>/.test(line)) {
    return line.replace(/^(\s{0,3})>/, "$1\\>");
  }
  if (/^\s{0,3}-{3,}\s*$/.test(line)) {
    return line.replace(/^(\s{0,3})(-)/, "$1\\$2");
  }
  if (/^\s{0,3}[-+](?:\s|$)/.test(line)) {
    return line.replace(/^(\s{0,3})([-+])(?=\s|$)/, "$1\\$2");
  }
  if (/^\s{0,3}\d{1,9}[.)](?:\s|$)/.test(line)) {
    return line.replace(/^(\s{0,3})(\d{1,9})([.)])(?=\s|$)/, "$1$2\\$3");
  }
  return line;
}

function serializeParagraphLines(node: PMNode, indent: string): string {
  const inline = serializeInline(node);
  return inline
    .split("\n")
    .map((line) => indent + escapeLeadingBlockSyntax(line))
    .join("\n");
}

function escapeMarkdownText(text: string, inTableCell: boolean): string {
  let s = text
    // Escape backslashes before ASCII punctuation (including `\`) so literal escapes round-trip
    .replace(/\\(?=[\\`*_{}[\]()#+\-.!~^=|<>:$])/g, "\\\\")
    // Escape literal `*`, `` ` ``, `[`, `]`
    .replace(/([*`[\]])/g, "\\$1")
    // Escape `_` outside intraword snake_case identifiers (`UART_Init` stays clean, `_em_` is escaped)
    .replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, "\\_")
    // Escape strikethrough `~~`
    .replace(/~~/g, "\\~\\~")
    // Escape paired sub/sup delimiters (`~sub~`, `^sup^` — no whitespace inside per Pandoc/markdown-it-sub/sup)
    // without disturbing range `~`, bitwise `~0x0F`, or exponent `2^32`.
    .replace(/(?<![\\~])~(?![~\s])([^\s~]+)~(?!~)/g, "\\~$1\\~")
    .replace(/(?<!\\)\^([^\s^]+)\^/g, "\\^$1\\^")
    // Escape supported inline HTML tags so literal text `<u>` / `<br>` never morphs into marks
    .replace(/<(\/?(?:u|kbd|sub|sup|mark|br)\b)/gi, "\\<$1");

  // Escape `==` only when it could otherwise form a `==highlight==` pair (keeps `a == 0 && b == 1` clean)
  if (/(?<!=)==(?![=\s])[^\n]*?(?<![=\s])==(?!=)/.test(s)) {
    s = s.replace(/==/g, "\\=\\=");
  }

  // Escape `$` only when it could otherwise be parsed as math (`$$` or balanced `$...$`)
  if (/\$\$|\$[^\n$]+\$/.test(s)) {
    s = s.replace(/\$/g, "\\$");
  }
  if (inTableCell) {
    s = s.replace(/\|/g, "\\|");
  }
  return s;
}

const FLANKING_MARKS = new Set(["strong", "em", "strike", "highlight"]);

function serializeInlineLeaf(child: PMNode, inTableCell: boolean): string {
  if (child.type === emdeSchema.nodes.hard_break) {
    return inTableCell || child.attrs.asHtml ? "<br>" : "  \n";
  }
  if (child.type === emdeSchema.nodes.image) {
    const titlePart = child.attrs.title ? ` "${child.attrs.title}"` : "";
    return `![${child.attrs.alt || ""}](${child.attrs.src}${titlePart})`;
  }
  if (child.type === emdeSchema.nodes.math_inline) {
    const rawLatex = String(child.attrs.latex || "");
    const latex = inTableCell ? rawLatex.replace(/(?<!\\)\|/g, "\\|") : rawLatex;
    return `$${latex}$`;
  }
  if (child.isText && child.text) {
    const hasCode = child.marks.some((m) => m.type === emdeSchema.marks.code);
    return hasCode
      ? formatInlineCode(child.text, inTableCell)
      : escapeMarkdownText(child.text, inTableCell);
  }
  return "";
}

function serializeInline(parent: PMNode, inTableCell = false): string {
  const items: Array<{ node: PMNode; marks: Mark[] }> = [];
  parent.forEach((child) => {
    items.push({ node: child, marks: orderContainerMarks(child.marks) });
  });

  const renderRange = (start: number, end: number, depth: number): string => {
    let out = "";
    let i = start;
    while (i < end) {
      const mark = items[i].marks[depth];
      if (!mark) {
        out += serializeInlineLeaf(items[i].node, inTableCell);
        i++;
        continue;
      }
      let j = i + 1;
      while (j < end && items[j].marks[depth]?.eq(mark)) {
        j++;
      }
      const inner = renderRange(i, j, depth + 1);
      if (FLANKING_MARKS.has(mark.type.name)) {
        const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
        if (!m || !m[2]) {
          out += inner;
        } else {
          out += `${m[1]}${markOpenToken(mark)}${m[2]}${markCloseToken(mark)}${m[3]}`;
        }
      } else {
        out += `${markOpenToken(mark)}${inner}${markCloseToken(mark)}`;
      }
      i = j;
    }
    return out;
  };

  return renderRange(0, items.length, 0);
}
