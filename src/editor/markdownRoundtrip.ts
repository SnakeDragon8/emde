import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import { Fragment, Mark, Node as PMNode } from "prosemirror-model";
import { emdeSchema } from "./schema";

const md = new MarkdownIt({
  html: true,
  linkify: false,
  typographer: false,
});

export interface RoundtripContext {
  eol: "\r\n" | "\n";
  trailingNewline: boolean;
}

/**
 * Deterministic lightweight hash for a serialized node fingerprint so untouched top-level
 * blocks can emit their exact original raw Markdown slice verbatim on save.
 */
export function computeNodeFingerprint(node: PMNode): string {
  return fingerprint(node, serializeBlockFresh(node));
}

// Persistent PM nodes survive unrelated edits and undo. Never key by position.
const blockSources = new WeakMap<PMNode, string>();

function fingerprint(node: PMNode, serialized: string): string {
  let h = 2166136261;
  for (let i = 0; i < serialized.length; i++) {
    h ^= serialized.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${node.type.name}:${(h >>> 0).toString(16)}:${serialized.length}`;
}

function attachRoundtripMeta(node: PMNode, rawSource: string | null, skipHash = false): PMNode {
  if (!rawSource || !("rawSource" in node.type.spec.attrs!)) {
    return node;
  }
  const rawHash = skipHash ? null : computeNodeFingerprint(node);
  const tagged = node.type.create(
    {
      ...node.attrs,
      rawSource,
      rawHash,
    },
    node.content,
    node.marks
  );
  if (!skipHash) {
    blockSources.set(tagged, rawSource);
  }
  return tagged;
}

/**
 * Parse a Markdown string into a ProseMirror doc while anchoring each top-level block to its
 * exact raw source slice (and preserving YAML Frontmatter, HTML comments, `#fragment` links,
 * math blocks, and `#emde=` sidecar diagrams).
 */
export function parseMarkdownToDoc(
  markdown: string,
  opts?: { readOnly?: boolean }
): {
  doc: PMNode;
  ctx: RoundtripContext;
} {
  const skipHash = Boolean(opts?.readOnly);
  const eol: "\r\n" | "\n" = markdown.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = markdown.endsWith("\n");
  const normalized = markdown.replace(/\r\n/g, "\n");
  const allLines = normalized.split("\n");
  const topBlocks: PMNode[] = [];

  let bodyStartLine = 0;

  // 1. Preserve YAML Frontmatter at line 0
  if (allLines[0] === "---") {
    let endIdx = -1;
    for (let i = 1; i < allLines.length; i++) {
      if (allLines[i] === "---" || allLines[i] === "...") {
        endIdx = i;
        break;
      }
    }
    if (endIdx > 0) {
      const rawFm = allLines.slice(0, endIdx + 1).join("\n");
      const inner = allLines.slice(1, endIdx).join("\n");
      const fmNode = emdeSchema.nodes.frontmatter.create({ content: inner });
      topBlocks.push(attachRoundtripMeta(fmNode, rawFm, skipHash));
      bodyStartLine = endIdx + 1;
      while (bodyStartLine < allLines.length && allLines[bodyStartLine].trim() === "") {
        bodyStartLine++;
      }
    }
  }

  // 2. Scan body lines, splitting out top-level block math ($$ ... $$) and HTML comments
  // while feeding standard blocks through markdown-it with exact line maps.
  const bodyLines = allLines.slice(bodyStartLine);
  const bodyText = bodyLines.join("\n");

  if (bodyText.trim().length > 0) {
    const segments = splitSpecialTopBlocks(bodyLines);
    for (const seg of segments) {
      if (seg.kind === "math_block") {
        const node = emdeSchema.nodes.math_block.create({ latex: seg.inner });
        topBlocks.push(attachRoundtripMeta(node, seg.raw, skipHash));
      } else if (seg.kind === "html_comment") {
        const node = emdeSchema.nodes.html_comment.create({ content: seg.raw.trim() });
        topBlocks.push(attachRoundtripMeta(node, seg.raw, skipHash));
      } else {
        const segLines = seg.raw.split("\n");
        const tokens = md.parse(seg.raw, {});
        const nodes = tokensToBlocks(tokens, segLines, true, skipHash);
        topBlocks.push(...nodes);
      }
    }
  }

  if (topBlocks.length === 0) {
    topBlocks.push(emdeSchema.nodes.paragraph.create());
  }

  return {
    doc: emdeSchema.nodes.doc.create(null, Fragment.fromArray(topBlocks)),
    ctx: { eol, trailingNewline },
  };
}

interface TopSegment {
  kind: "markdown" | "math_block" | "html_comment";
  raw: string;
  inner: string;
}

function splitSpecialTopBlocks(lines: string[]): TopSegment[] {
  const segments: TopSegment[] = [];
  let mdBuf: string[] = [];
  let inFence: { char: string; len: number } | null = null;

  const flushMd = () => {
    const joined = mdBuf.join("\n");
    if (joined.trim().length > 0) {
      segments.push({ kind: "markdown", raw: joined, inner: joined });
    }
    mdBuf = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (inFence) {
      mdBuf.push(line);
      if (
        trimmed.length >= inFence.len &&
        [...trimmed].every((c) => c === inFence!.char)
      ) {
        inFence = null;
      }
      i++;
      continue;
    }

    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      inFence = { char: fenceMatch[1][0], len: fenceMatch[1].length };
      mdBuf.push(line);
      i++;
      continue;
    }

    // Top-level $$ math block
    if (trimmed === "$$") {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== "$$") {
        j++;
      }
      if (j < lines.length) {
        flushMd();
        const raw = lines.slice(i, j + 1).join("\n");
        const inner = lines.slice(i + 1, j).join("\n");
        segments.push({ kind: "math_block", raw, inner });
        i = j + 1;
        continue;
      }
    }

    // Single-line or multi-line standalone HTML comment (e.g. <!-- emde:src=... -->)
    if (trimmed.startsWith("<!--")) {
      let j = i;
      while (j < lines.length && !lines[j].includes("-->")) {
        j++;
      }
      if (j < lines.length) {
        flushMd();
        const raw = lines.slice(i, j + 1).join("\n");
        segments.push({ kind: "html_comment", raw, inner: raw });
        i = j + 1;
        continue;
      }
    }

    mdBuf.push(line);
    i++;
  }

  flushMd();
  return segments;
}

function sliceLines(lines: string[], map: [number, number] | null): string | null {
  if (!map) return null;
  const [start, end] = map;
  if (start < 0 || end <= start || start >= lines.length) return null;
  // Trim trailing blank lines inside the slice so block separator stays clean
  let actualEnd = Math.min(end, lines.length);
  while (actualEnd > start + 1 && lines[actualEnd - 1].trim() === "") {
    actualEnd--;
  }
  return lines.slice(start, actualEnd).join("\n");
}

function tokensToBlocks(
  tokens: Token[],
  segLines: string[],
  isTopLevel: boolean,
  skipHash = false
): PMNode[] {
  const result: PMNode[] = [];
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];

    if (tok.type === "heading_open") {
      const level = Number(tok.tag.slice(1)) || 1;
      const inlineTok = tokens[i + 1];
      const inlineContent = inlineTok ? parseInlineTokens(inlineTok.children || []) : [];
      let node = emdeSchema.nodes.heading.create({ level }, inlineContent);
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      result.push(node);
      i += 3;
      continue;
    }

    if (tok.type === "paragraph_open") {
      const inlineTok = tokens[i + 1];
      const rawSlice = isTopLevel ? sliceLines(segLines, tok.map) : null;

      // Check if this paragraph is purely a sidecar diagram image `![alt](path.png#emde=foo.emde.html)`
      const diagramMatch = tryExtractDiagramEmbed(inlineTok?.children || []);
      if (isTopLevel && diagramMatch) {
        let node = emdeSchema.nodes.diagram_embed.create(diagramMatch);
        node = attachRoundtripMeta(node, rawSlice, skipHash);
        result.push(node);
        i += 3;
        continue;
      }

      const inlineContent = inlineTok ? parseInlineTokens(inlineTok.children || []) : [];
      let node = emdeSchema.nodes.paragraph.create(null, inlineContent);
      if (isTopLevel) node = attachRoundtripMeta(node, rawSlice, skipHash);
      result.push(node);
      i += 3;
      continue;
    }

    if (tok.type === "fence" || tok.type === "code_block") {
      const info = (tok.info || "").trim();
      const language = (info.split(/\s+/)[0] || "").toLowerCase();
      const live = /\blive\b/.test(info);
      const fence = tok.markup && tok.markup.startsWith("~") ? "~~~" : "```";
      const codeText = tok.content.endsWith("\n") ? tok.content.slice(0, -1) : tok.content;
      const textNode = codeText ? emdeSchema.text(codeText) : null;
      let node = emdeSchema.nodes.code_block.create(
        { language, info, fence, live },
        textNode ? [textNode] : []
      );
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      result.push(node);
      i += 1;
      continue;
    }

    if (tok.type === "hr") {
      let node = emdeSchema.nodes.horizontal_rule.create();
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      result.push(node);
      i += 1;
      continue;
    }

    if (tok.type === "html_block") {
      const raw = (isTopLevel ? sliceLines(segLines, tok.map) : null) ?? tok.content.trimEnd();
      let node = emdeSchema.nodes.html_comment.create({ content: raw.trim() });
      if (isTopLevel) node = attachRoundtripMeta(node, raw, skipHash);
      result.push(node);
      i += 1;
      continue;
    }

    if (tok.type === "blockquote_open") {
      const closeIdx = findClosingIndex(tokens, i, "blockquote_open", "blockquote_close");
      const inner = tokensToBlocks(tokens.slice(i + 1, closeIdx), segLines, false, skipHash);
      let node = emdeSchema.nodes.blockquote.create(
        null,
        inner.length ? inner : [emdeSchema.nodes.paragraph.create()]
      );
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      result.push(node);
      i = closeIdx + 1;
      continue;
    }

    if (tok.type === "bullet_list_open" || tok.type === "ordered_list_open") {
      const closeType =
        tok.type === "bullet_list_open" ? "bullet_list_close" : "ordered_list_close";
      const closeIdx = findClosingIndex(tokens, i, tok.type, closeType);
      const listItems = parseListItems(tokens.slice(i + 1, closeIdx), segLines);
      let node: PMNode;
      if (tok.type === "bullet_list_open") {
        const marker = tok.markup || "-";
        node = emdeSchema.nodes.bullet_list.create({ marker }, listItems);
      } else {
        const startAttr = tok.attrGet("start");
        const order = startAttr ? Number(startAttr) : 1;
        node = emdeSchema.nodes.ordered_list.create({ order }, listItems);
      }
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      result.push(node);
      i = closeIdx + 1;
      continue;
    }

    if (tok.type === "table_open") {
      const closeIdx = findClosingIndex(tokens, i, "table_open", "table_close");
      const rows = parseTableRows(tokens.slice(i + 1, closeIdx));
      if (rows.length > 0) {
        let node = emdeSchema.nodes.table.create(null, rows);
        if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
        result.push(node);
      }
      i = closeIdx + 1;
      continue;
    }

    i += 1;
  }

  return result;
}

function tryExtractDiagramEmbed(
  children: Token[]
): { alt: string; src: string; emdeFile: string } | null {
  if (children.length !== 1 || children[0].type !== "image") return null;
  const img = children[0];
  const src = img.attrGet("src") || "";
  const match = src.match(/#emde=([^&#\s]+)$/);
  if (!match) return null;
  return {
    alt: img.content || "",
    src,
    emdeFile: match[1],
  };
}

function findClosingIndex(
  tokens: Token[],
  openIdx: number,
  openType: string,
  closeType: string
): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    if (tokens[i].type === openType) depth++;
    else if (tokens[i].type === closeType) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function parseListItems(tokens: Token[], segLines: string[]): PMNode[] {
  const items: PMNode[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].type === "list_item_open") {
      const closeIdx = findClosingIndex(tokens, i, "list_item_open", "list_item_close");
      const inner = tokensToBlocks(tokens.slice(i + 1, closeIdx), segLines, false);
      let checked: boolean | null = null;

      // Detect GFM task item `[ ] ` or `[x] ` at beginning of first paragraph
      if (inner.length > 0 && inner[0].type === emdeSchema.nodes.paragraph) {
        const firstPara = inner[0];
        const text = firstPara.textContent;
        const m = text.match(/^\[([ xX])\]\s+/);
        if (m) {
          checked = m[1].toLowerCase() === "x";
          // Strip the leading `[x] ` prefix from first text child
          const stripped = stripLeadingCharsFromParagraph(firstPara, m[0].length);
          inner[0] = stripped;
        }
      }

      const content =
        inner.length > 0 && inner[0].type === emdeSchema.nodes.paragraph
          ? inner
          : [emdeSchema.nodes.paragraph.create(), ...inner];
      items.push(emdeSchema.nodes.list_item.create({ checked }, content));
      i = closeIdx + 1;
    } else {
      i++;
    }
  }
  return items;
}

function stripLeadingCharsFromParagraph(para: PMNode, count: number): PMNode {
  let remaining = count;
  const newChildren: PMNode[] = [];
  para.forEach((child) => {
    if (remaining <= 0) {
      newChildren.push(child);
      return;
    }
    if (child.isText && child.text) {
      if (child.text.length <= remaining) {
        remaining -= child.text.length;
      } else {
        newChildren.push(emdeSchema.text(child.text.slice(remaining), child.marks));
        remaining = 0;
      }
    } else {
      newChildren.push(child);
    }
  });
  return emdeSchema.nodes.paragraph.create(para.attrs, newChildren);
}

function parseTableRows(tokens: Token[]): PMNode[] {
  const rows: PMNode[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].type === "tr_open") {
      const closeIdx = findClosingIndex(tokens, i, "tr_open", "tr_close");
      const cells: PMNode[] = [];
      let j = i + 1;
      while (j < closeIdx) {
        const cellTok = tokens[j];
        if (cellTok.type === "th_open" || cellTok.type === "td_open") {
          const isHeader = cellTok.type === "th_open";
          const cellClose = findClosingIndex(
            tokens,
            j,
            cellTok.type,
            isHeader ? "th_close" : "td_close"
          );
          const inlineTok = tokens[j + 1];
          const inlineContent =
            inlineTok && inlineTok.type === "inline"
              ? parseInlineTokens(inlineTok.children || [])
              : [];
          const styleAttr = cellTok.attrGet("style") || "";
          const alignMatch = styleAttr.match(/text-align:\s*(left|center|right)/);
          const align = alignMatch ? alignMatch[1] : null;
          const para = emdeSchema.nodes.paragraph.create(null, inlineContent);
          const cellNode = (
            isHeader ? emdeSchema.nodes.table_header : emdeSchema.nodes.table_cell
          ).create({ align }, [para]);
          cells.push(cellNode);
          j = cellClose + 1;
        } else {
          j++;
        }
      }
      if (cells.length > 0) {
        rows.push(emdeSchema.nodes.table_row.create(null, cells));
      }
      i = closeIdx + 1;
    } else {
      i++;
    }
  }
  return rows;
}

function parseInlineTokens(children: Token[]): PMNode[] {
  const out: PMNode[] = [];
  const activeMarks: Mark[] = [];

  const pushTextWithInlineMath = (text: string) => {
    // Parse inline `$...$` math (not `$$`, and not escaped `\$`)
    const re = /(?<!\\)\$(?!\$)([^$\n]+?)(?<!\\)\$/g;
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index > lastIdx) {
        out.push(emdeSchema.text(text.slice(lastIdx, m.index), activeMarks));
      }
      out.push(emdeSchema.nodes.math_inline.create({ latex: m[1].trim() }));
      lastIdx = m.index + m[0].length;
    }
    if (lastIdx < text.length) {
      out.push(emdeSchema.text(text.slice(lastIdx), activeMarks));
    }
  };

  for (const tok of children) {
    switch (tok.type) {
      case "text":
        if (tok.content) pushTextWithInlineMath(tok.content);
        break;
      case "code_inline":
        if (tok.content) {
          out.push(
            emdeSchema.text(tok.content, [...activeMarks, emdeSchema.marks.code.create()])
          );
        }
        break;
      case "softbreak":
        out.push(emdeSchema.text("\n", activeMarks));
        break;
      case "hardbreak":
        out.push(emdeSchema.nodes.hard_break.create());
        break;
      case "strong_open":
        activeMarks.push(emdeSchema.marks.strong.create());
        break;
      case "strong_close":
        popMark(activeMarks, "strong");
        break;
      case "em_open":
        activeMarks.push(emdeSchema.marks.em.create());
        break;
      case "em_close":
        popMark(activeMarks, "em");
        break;
      case "s_open":
        activeMarks.push(emdeSchema.marks.strike.create());
        break;
      case "s_close":
        popMark(activeMarks, "strike");
        break;
      case "link_open":
        activeMarks.push(
          emdeSchema.marks.link.create({
            href: tok.attrGet("href") || "",
            title: tok.attrGet("title"),
          })
        );
        break;
      case "link_close":
        popMark(activeMarks, "link");
        break;
      case "image":
        out.push(
          emdeSchema.nodes.image.create({
            src: tok.attrGet("src") || "",
            alt: tok.content || "",
            title: tok.attrGet("title"),
          })
        );
        break;
      case "html_inline":
        if (tok.content) out.push(emdeSchema.text(tok.content, activeMarks));
        break;
      default:
        break;
    }
  }
  return out;
}

function popMark(stack: Mark[], name: string) {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].type.name === name) {
      stack.splice(i, 1);
      return;
    }
  }
}

/**
 * Serialize a ProseMirror doc back to Markdown using block-level roundtrip preservation:
 * any top-level block whose fingerprint matches its loaded `rawHash` emits its exact original
 * `rawSource` verbatim, ensuring zero unrelated Git Diff churn.
 */
export function serializeDocToMarkdown(doc: PMNode, ctx?: RoundtripContext): string {
  let joined = "";
  let previousComment = false;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    let source = blockSources.get(child);
    if (source === undefined) {
      const fresh = serializeBlockFresh(child);
      const { rawSource, rawHash } = child.attrs;
      source = rawSource && rawHash && fingerprint(child, fresh) === rawHash
        ? String(rawSource) : fresh;
      blockSources.set(child, source);
    }
    // A source anchor stays directly attached to its fenced block.
    if (i) joined += previousComment && child.type === emdeSchema.nodes.code_block ? "\n" : "\n\n";
    joined += source;
    previousComment = child.type === emdeSchema.nodes.html_comment;
  }

  if (ctx?.trailingNewline && !joined.endsWith("\n")) {
    joined += "\n";
  }
  if (ctx?.eol === "\r\n") {
    joined = joined.replace(/\n/g, "\r\n");
  }
  return joined;
}

export function serializeBlockFresh(node: PMNode, indent = ""): string {
  switch (node.type.name) {
    case "frontmatter":
      return `---\n${node.attrs.content}\n---`;
    case "html_comment":
      return String(node.attrs.content || "");
    case "paragraph":
      return indent + serializeInline(node);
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
      const fence = String(node.attrs.fence || "```");
      const info = String(node.attrs.info || node.attrs.language || "").trim();
      const body = node.textContent;
      return `${indent}${fence}${info}\n${body}\n${indent}${fence}`;
    }
    case "blockquote": {
      const innerLines: string[] = [];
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
      lines.push(`${indent}${prefix}${taskPrefix}${serializeInline(child)}`);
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
      cells.push(serializeInline(cell.child(0)).replace(/\|/g, "\\|"));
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

function serializeInline(parent: PMNode): string {
  let out = "";
  parent.forEach((child) => {
    if (child.type === emdeSchema.nodes.hard_break) {
      out += "  \n";
      return;
    }
    if (child.type === emdeSchema.nodes.image) {
      const titlePart = child.attrs.title ? ` "${child.attrs.title}"` : "";
      out += `![${child.attrs.alt || ""}](${child.attrs.src}${titlePart})`;
      return;
    }
    if (child.type === emdeSchema.nodes.math_inline) {
      out += `$${child.attrs.latex}$`;
      return;
    }
    if (child.isText && child.text) {
      let text = child.text;
      const hasCode = child.marks.some((m) => m.type === emdeSchema.marks.code);
      if (hasCode) {
        const delim = text.includes("`") ? "``" : "`";
        text = `${delim}${text}${delim}`;
      }
      if (child.marks.some((m) => m.type === emdeSchema.marks.strong)) {
        text = `**${text}**`;
      }
      if (child.marks.some((m) => m.type === emdeSchema.marks.em)) {
        text = `*${text}*`;
      }
      if (child.marks.some((m) => m.type === emdeSchema.marks.strike)) {
        text = `~~${text}~~`;
      }
      const linkMark = child.marks.find((m) => m.type === emdeSchema.marks.link);
      if (linkMark) {
        const titlePart = linkMark.attrs.title ? ` "${linkMark.attrs.title}"` : "";
        text = `[${text}](${linkMark.attrs.href}${titlePart})`;
      }
      out += text;
    }
  });
  return out;
}
