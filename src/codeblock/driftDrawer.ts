import type { AnchorCheckResult } from "@/types/emde";
import {
  asciiDiagramSpanClass,
  isAsciiDiagramBlock,
  scanAsciiDiagramLineSpans,
} from "@/utils/asciiDiagram";
import { collectCodeScopes, renderHighlightedCodeInto } from "@/utils/syntaxHighlight";

export function renderDriftDrawerInto(
  drawerEl: HTMLElement,
  driftState: AnchorCheckResult,
  language: string,
  onSync: () => void,
  onClose: () => void
): void {
  drawerEl.innerHTML = "";
  if (driftState.status !== "drifted") return;

  const head = document.createElement("div");
  head.className = "emde-drift-head";

  const title = document.createElement("span");
  title.className = "emde-drift-title";
  const lineRange =
    driftState.liveStartLine && driftState.liveEndLine
      ? `L${driftState.liveStartLine}–${driftState.liveEndLine}`
      : "";
  title.textContent = `${driftState.src} › ${driftState.locatorLabel}${
    lineRange ? ` (${lineRange})` : ""
  }`;
  head.appendChild(title);

  const btns = document.createElement("div");
  btns.className = "emde-drift-actions";

  const syncBtn = document.createElement("button");
  syncBtn.type = "button";
  syncBtn.className = "emde-drift-sync-btn";
  syncBtn.setAttribute("data-testid", "drift-sync-apply");
  syncBtn.textContent = "同步源码";
  syncBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onSync();
  });

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "emde-drift-close-btn";
  closeBtn.textContent = "收起";
  closeBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClose();
  });

  btns.appendChild(syncBtn);
  btns.appendChild(closeBtn);
  head.appendChild(btns);
  drawerEl.appendChild(head);

  const body = document.createElement("div");
  body.className = "emde-diff-lines";
  const hunks = driftState.diff?.hunks ?? [];
  for (const h of hunks) {
    const hh = document.createElement("div");
    hh.className = "emde-diff-hunk-head";
    hh.textContent = h.header;
    body.appendChild(hh);
    for (const l of h.lines) {
      const row = document.createElement("div");
      row.className = `emde-diff-line is-${l.kind}`;
      const lno = document.createElement("span");
      lno.className = "emde-diff-lno";
      const lineNum = l.newLine ?? l.oldLine;
      lno.textContent = lineNum !== null ? String(lineNum) : "";
      const gutter = document.createElement("span");
      gutter.className = "emde-diff-gutter";
      gutter.textContent = l.kind === "insert" ? "+" : l.kind === "delete" ? "−" : " ";
      const txt = document.createElement("code");
      renderHighlightedCodeInto(txt, l.text, language || "c");
      row.appendChild(lno);
      row.appendChild(gutter);
      row.appendChild(txt);
      body.appendChild(row);
    }
  }
  drawerEl.appendChild(body);
}

export function buildPrintSourcePre(
  fullText: string,
  lang: string,
  isCStyle: boolean,
  inactiveLines: Set<number>
): HTMLPreElement {
  const pre = document.createElement("pre");
  pre.className = "emde-print-source is-code-lines";
  const isDiagram = isAsciiDiagramBlock(lang, fullText);
  const scope = isCStyle && !isDiagram ? collectCodeScopes(fullText) : undefined;
  const lines = fullText.split("\n");
  const frag = document.createDocumentFragment();
  for (let i = 0; i < lines.length; i++) {
    const lineEl = document.createElement("div");
    lineEl.className = "emde-print-line";
    if (inactiveLines.has(i + 1)) {
      lineEl.classList.add("emde-inactive-line");
    }
    const numEl = document.createElement("span");
    numEl.className = "emde-print-lno";
    numEl.textContent = String(i + 1);
    const codeEl = document.createElement("span");
    codeEl.className = "emde-print-code";
    const text = lines[i];
    if (text.length > 0) {
      if (isDiagram) {
        const spans = scanAsciiDiagramLineSpans(text);
        let cur = 0;
        for (const sp of spans) {
          if (sp.from > cur) {
            codeEl.appendChild(document.createTextNode(text.slice(cur, sp.from)));
          }
          const spanEl = document.createElement("span");
          spanEl.className = asciiDiagramSpanClass(sp.kind);
          spanEl.textContent = text.slice(sp.from, sp.to);
          codeEl.appendChild(spanEl);
          cur = sp.to;
        }
        if (cur < text.length) {
          codeEl.appendChild(document.createTextNode(text.slice(cur)));
        }
      } else {
        renderHighlightedCodeInto(codeEl, text, lang || "text", scope);
      }
    } else {
      codeEl.textContent = "\u00A0";
    }
    lineEl.appendChild(numEl);
    lineEl.appendChild(codeEl);
    frag.appendChild(lineEl);
  }
  pre.appendChild(frag);
  return pre;
}
