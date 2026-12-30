import React, { useEffect, useMemo, useState } from "react";
import MarkdownIt from "markdown-it";
import katex from "katex";
import { BookOpen, Layers, Moon, PanelLeft, Sun } from "lucide-react";
import type {
  AbiSpec,
  AnnotationDocument,
  CalcBlockResult,
  HexAnalysisResult,
  HexDiffResult,
  MemMapResult,
  RegBlockResult,
  RegDiffResult,
  StructLayout,
  ThemeMode,
} from "@/types/emde";
import {
  CalcViewer,
  HexDiffViewer,
  HexViewer,
  LayeredAnnotationCanvas,
  MemMapViewer,
  RegDiffViewer,
  RegViewer,
  StructLayoutPane,
  WaveDromViewer,
  syntaxKindToClass,
  tokenizeCodeLine,
} from "@/viewer";
import { resolveImageDarkMode, resolveImageThemeVisibility } from "@/utils/darkMediaAdapt";
import { deriveThemeVariantCandidates, shouldSkipAutoVariantProbe } from "@/utils/themeImageNaming";

export interface FrozenAnnotationPayload {
  doc: AnnotationDocument;
  baseImageDataUrl: string;
}

export interface FrozenExportPayload {
  title: string;
  markdown: string;
  theme: ThemeMode;
  exportedAt: string;
  hexBlocks: Record<string, HexAnalysisResult>;
  hexDiffBlocks: Record<string, HexDiffResult>;
  regBlocks: Record<string, RegBlockResult>;
  regDiffBlocks: Record<string, RegDiffResult>;
  memmapBlocks?: Record<string, MemMapResult>;
  calcBlocks?: Record<string, CalcBlockResult>;
  structLayouts: Record<string, StructLayout[]>;
  annotations: Record<string, FrozenAnnotationPayload>;
  inlineImages: Record<string, string>;
  diagrams: Record<string, string>;
  mermaidSvgs: Record<string, string>;
  warnings: string[];
}

type DocSegment =
  | { kind: "prose"; text: string }
  | { kind: "fence"; fenceIndex: number; lang: string; info: string; code: string }
  | { kind: "annotation"; alt: string; rawSrc: string; annFile: string }
  | { kind: "diagram"; alt: string; rawSrc: string; emdeFile: string };

interface TocEntry {
  id: string;
  level: number;
  text: string;
}

function stripFrontmatter(md: string): string {
  const m = md.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return m ? md.slice(m[0].length) : md;
}

function splitMarkdownSegments(rawMd: string): { segments: DocSegment[]; toc: TocEntry[] } {
  const md = stripFrontmatter(rawMd);
  const lines = md.split(/\r?\n/);
  const segments: DocSegment[] = [];
  const toc: TocEntry[] = [];
  let proseBuf: string[] = [];
  let fenceIndex = 0;
  let headingSeq = 0;

  const flushProse = () => {
    const joined = proseBuf.join("\n").trim();
    proseBuf = [];
    if (joined) segments.push({ kind: "prose", text: joined });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trimStart();

    // Fenced code block
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      const fenceCh = trimmed[0];
      let fenceLen = 0;
      while (fenceLen < trimmed.length && trimmed[fenceLen] === fenceCh) fenceLen++;
      const info = trimmed.slice(fenceLen).trim();
      const lang = (info.split(/\s+/)[0] || "").toLowerCase();
      flushProse();
      i++;
      const bodyLines: string[] = [];
      while (i < lines.length) {
        const lTrim = lines[i].trimStart();
        let closeLen = 0;
        while (closeLen < lTrim.length && lTrim[closeLen] === fenceCh) closeLen++;
        if (closeLen >= fenceLen && lTrim.slice(closeLen).trim() === "") {
          i++;
          break;
        }
        bodyLines.push(lines[i]);
        i++;
      }
      segments.push({
        kind: "fence",
        fenceIndex: fenceIndex++,
        lang,
        info,
        code: bodyLines.join("\n"),
      });
      continue;
    }

    // Standalone sidecar annotation / diagram image block
    const imgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
    if (imgMatch) {
      const alt = imgMatch[1];
      const rawSrc = imgMatch[2];
      const hashIdx = rawSrc.indexOf("#");
      if (hashIdx >= 0) {
        const params = new URLSearchParams(rawSrc.slice(hashIdx + 1));
        const annFile = params.get("emde-ann");
        const emdeFile = params.get("emde");
        if (annFile) {
          flushProse();
          segments.push({ kind: "annotation", alt, rawSrc, annFile });
          i++;
          continue;
        }
        if (emdeFile) {
          flushProse();
          segments.push({ kind: "diagram", alt, rawSrc, emdeFile });
          i++;
          continue;
        }
      }
    }

    // Track headings for TOC
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      toc.push({
        id: `emde-h-${++headingSeq}`,
        level: hMatch[1].length,
        text: hMatch[2].replace(/[*`[\]]/g, "").trim(),
      });
    }

    proseBuf.push(line);
    i++;
  }
  flushProse();

  return { segments, toc };
}

function sanitizeInlineSvg(svg: string): string {
  if (typeof DOMParser === "undefined") {
    return svg
      .replace(/<script\b[\s\S]*?<\/script>/gi, "")
      .replace(/<(?:iframe|object|embed|animate|set)\b[\s\S]*?(?:\/>|<\/(?:iframe|object|embed|animate|set)>)/gi, "")
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/(href|xlink:href)\s*=\s*(?:"\s*(?:javascript|data:text\/html):[^"]*"|'\s*(?:javascript|data:text\/html):[^']*')/gi, "");
  }
  const htmlDoc = new DOMParser().parseFromString(svg, "text/html");
  let svgEl = htmlDoc.body.querySelector("svg");
  if (!svgEl) {
    const xmlDoc = new DOMParser().parseFromString(svg, "image/svg+xml");
    const root = xmlDoc.documentElement;
    if (root && root.tagName.toLowerCase() === "svg") svgEl = root as unknown as SVGSVGElement;
  }
  if (!svgEl) return "";
  svgEl.querySelectorAll("script, iframe, object, embed, animate, set").forEach((el) => el.remove());
  const stack: Element[] = [svgEl];
  while (stack.length > 0) {
    const el = stack.pop()!;
    for (let i = el.attributes.length - 1; i >= 0; i--) {
      const attr = el.attributes[i];
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
      } else if (
        (name === "href" || name === "xlink:href" || name === "src") &&
        (val.startsWith("javascript:") || val.startsWith("data:text/html"))
      ) {
        el.removeAttribute(attr.name);
      }
    }
    for (let i = 0; i < el.children.length; i++) stack.push(el.children[i]);
  }
  return typeof XMLSerializer !== "undefined"
    ? new XMLSerializer().serializeToString(svgEl)
    : svgEl.outerHTML;
}

function escapeHtmlAttr(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function createOfflineMarkdownEngine(): MarkdownIt {
  const md = new MarkdownIt({ html: false, linkify: true, typographer: false });

  // Tag standalone paragraphs whose ONLY non-whitespace content is same-theme image(s)
  // so CSS collapses opposite-theme paragraphs cleanly without hiding prose paragraphs.
  md.core.ruler.push("emde_theme_only_paragraphs", (state) => {
    const tokens = state.tokens;
    for (let i = 0; i + 2 < tokens.length; i++) {
      if (tokens[i].type !== "paragraph_open" || tokens[i + 1].type !== "inline") continue;
      const children = tokens[i + 1].children;
      if (!children || children.length === 0) continue;
      let onlyKind: "dark" | "light" | null = null;
      let imgCount = 0;
      let hasOther = false;
      for (const ch of children) {
        if (ch.type === "image") {
          const vis = resolveImageThemeVisibility(ch.attrGet("src") || "");
          if (vis !== "dark-only" && vis !== "light-only") {
            hasOther = true;
            break;
          }
          const kind = vis === "dark-only" ? "dark" : "light";
          if (onlyKind !== null && onlyKind !== kind) {
            hasOther = true;
            break;
          }
          onlyKind = kind;
          imgCount += 1;
        } else if (ch.type === "softbreak" || ch.type === "hardbreak") {
          continue;
        } else if (ch.type === "text" && ch.content.trim().length === 0) {
          continue;
        } else {
          hasOther = true;
          break;
        }
      }
      if (!hasOther && imgCount > 0 && onlyKind !== null) {
        tokens[i].attrSet("data-theme-only-block", onlyKind);
      }
    }
  });

  const defaultImage =
    md.renderer.rules.image ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const src = token.attrGet("src") || "";
    const alt = self.renderInlineAsText(token.children || [], options, env);
    const title = token.attrGet("title") || "";
    const clean = src.split("#", 1)[0].split("?", 1)[0];

    if (/\.pdf$/i.test(clean)) {
      const label = alt.trim() || clean.split("/").pop() || clean;
      return `<span class="emde-v-pdf-ref">📄 <strong>数据手册引用</strong>：<code>${escapeHtmlAttr(
        label
      )}</code>（<code>${escapeHtmlAttr(src)}</code>）</span>`;
    }

    const inlineImages =
      (env as { inlineImages?: Record<string, string> } | undefined)?.inlineImages ?? {};
    const dataUrl = inlineImages[src] || inlineImages[clean];
    const visibility = resolveImageThemeVisibility(src);
    const titleAttr = title ? ` title="${escapeHtmlAttr(title)}"` : "";
    const altAttr = ` alt="${escapeHtmlAttr(alt)}"`;

    if (visibility === "dark-only" || visibility === "light-only") {
      const resolvedSrc = dataUrl || src;
      const themeOnly = visibility === "dark-only" ? "dark" : "light";
      const darkAdapt = resolveImageDarkMode(src, resolvedSrc, undefined, visibility === "dark-only");
      return `<img src="${escapeHtmlAttr(resolvedSrc)}"${altAttr}${titleAttr} data-theme-only="${themeOnly}" data-dark-adapt="${darkAdapt}" />`;
    }

    if (!shouldSkipAutoVariantProbe(src) && dataUrl) {
      const spec = deriveThemeVariantCandidates(clean);
      if (spec) {
        if (spec.selfRole === "dark") {
          const matchedLight = spec.lightCandidates.find((c) => Boolean(inlineImages[c]));
          if (matchedLight) {
            return (
              `<img src="${escapeHtmlAttr(inlineImages[matchedLight])}"${altAttr}${titleAttr} data-theme-only="light" />` +
              `<img src="${escapeHtmlAttr(dataUrl)}"${altAttr}${titleAttr} data-theme-only="dark" data-dark-adapt="original" />`
            );
          }
        } else {
          const matchedDark = spec.darkCandidates.find((c) => Boolean(inlineImages[c]));
          if (matchedDark) {
            return (
              `<img src="${escapeHtmlAttr(dataUrl)}"${altAttr}${titleAttr} data-theme-only="light" />` +
              `<img src="${escapeHtmlAttr(inlineImages[matchedDark])}"${altAttr}${titleAttr} data-theme-only="dark" data-dark-adapt="original" />`
            );
          }
        }
      }
    }

    if (dataUrl) {
      const darkAdapt = resolveImageDarkMode(src, dataUrl);
      return `<img src="${escapeHtmlAttr(dataUrl)}"${altAttr}${titleAttr} data-dark-adapt="${darkAdapt}" />`;
    }

    const darkAdapt = resolveImageDarkMode(src, src);
    token.attrSet("data-dark-adapt", darkAdapt);
    return defaultImage(tokens, idx, options, env, self);
  };

  return md;
}

function renderProseHtml(
  mdEngine: MarkdownIt,
  proseText: string,
  inlineImages: Record<string, string>,
  headingStart: number
): { html: string; nextHeading: number } {
  // Render block & inline KaTeX before markdown-it
  const placeholders: string[] = [];
  const stash = (html: string) => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `EMDEMATHPLACEHOLDER${idx}END`;
  };

  let pre = proseText.replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) => {
    try {
      return stash(katex.renderToString(tex.trim(), { displayMode: true, throwOnError: false }));
    } catch {
      return _m;
    }
  });
  pre = pre.replace(/(?<!\$)\$(?!\$)([^\n$]+?)(?<!\$)\$(?!\$)/g, (_m, tex: string) => {
    try {
      return stash(katex.renderToString(tex.trim(), { displayMode: false, throwOnError: false }));
    } catch {
      return _m;
    }
  });

  let nextHeading = headingStart;
  let html = mdEngine.render(pre, { inlineImages });
  html = html.replace(/<h([1-4])>/g, (_m, lvl: string) => {
    nextHeading += 1;
    return `<h${lvl} id="emde-h-${nextHeading}">`;
  });
  html = html.replace(/EMDEMATHPLACEHOLDER(\d+)END/g, (_m, n: string) => placeholders[Number(n)] || "");
  return { html, nextHeading };
}

const HighlightedCodeCard: React.FC<{
  lang: string;
  info: string;
  code: string;
  structLayouts?: StructLayout[];
}> = React.memo(({ lang, info, code, structLayouts }) => {
  const [showStruct, setShowStruct] = useState(false);
  const [selectedStruct, setSelectedStruct] = useState(structLayouts?.[0]?.name ?? "");
  const [abi, setAbi] = useState<AbiSpec>({ pointerBits: 32, endian: "little", pack: null });
  const tokenizedLines = useMemo(
    () => code.split(/\r?\n/).map((line) => tokenizeCodeLine(line, lang)),
    [code, lang]
  );

  return (
    <div className="emde-v-block">
      <div className="emde-v-block-bar">
        <span>{info || lang || "text"}</span>
        {structLayouts && structLayouts.length > 0 && (
          <button
            type="button"
            className={`emde-v-btn${showStruct ? " is-active" : ""}`}
            onClick={() => setShowStruct((v) => !v)}
          >
            <Layers size={12.5} />
            <span>布局 ({structLayouts.length})</span>
          </button>
        )}
      </div>
      <pre className="emde-v-code-pre">
        <code>
          {tokenizedLines.map((toks, idx) => (
            <span key={idx} className="emde-v-code-line">
              {toks.map((t, ti) => {
                const cls = syntaxKindToClass(t.kind);
                return cls ? (
                  <span key={ti} className={cls}>
                    {t.text}
                  </span>
                ) : (
                  t.text
                );
              })}
              {"\n"}
            </span>
          ))}
        </code>
      </pre>
      {showStruct && structLayouts && structLayouts.length > 0 && (
        <div className="emde-v-struct-drawer">
          <StructLayoutPane
            structLayouts={structLayouts}
            structSourceLabel="冻结快照"
            selectedStructName={selectedStruct || structLayouts[0].name}
            focusedStructTarget={null}
            clearedFocusField={false}
            activeAbi={abi}
            copiedKey={null}
            onSelectStruct={setSelectedStruct}
            onClearFocusField={() => {}}
            onChangeAbi={setAbi}
            onCopyInline={() => {}}
            onOpenContextMenu={() => {}}
          />
        </div>
      )}
    </div>
  );
});

export const ViewerApp: React.FC<{ payload: FrozenExportPayload }> = ({ payload }) => {
  const [theme, setTheme] = useState<ThemeMode>(payload.theme || "light");
  const [tocOpen, setTocOpen] = useState(true);
  const [selectedAnnMap, setSelectedAnnMap] = useState<Record<string, string | null>>({});

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const mdEngine = useMemo(() => createOfflineMarkdownEngine(), []);
  const { segments, toc, proseHtmlByIndex } = useMemo(() => {
    const parsed = splitMarkdownSegments(payload.markdown);
    const htmlMap = new Map<number, string>();
    let headingSeq = 0;
    parsed.segments.forEach((seg, idx) => {
      if (seg.kind === "prose") {
        const rendered = renderProseHtml(mdEngine, seg.text, payload.inlineImages, headingSeq);
        htmlMap.set(idx, rendered.html);
        headingSeq = rendered.nextHeading;
      }
    });
    return { ...parsed, proseHtmlByIndex: htmlMap };
  }, [mdEngine, payload.inlineImages, payload.markdown]);

  return (
    <div className="emde-v-app" data-testid="emde-offline-viewer">
      <header className="emde-v-topbar">
        <div className="emde-v-brand">
          <button
            type="button"
            className={`emde-v-btn${tocOpen ? " is-active" : ""}`}
            onClick={() => setTocOpen((v) => !v)}
            title="目录大纲"
          >
            <PanelLeft size={13.5} />
          </button>
          <span className="emde-v-title">{payload.title || "EMDE 离线交互文档"}</span>
        </div>

        <div className="emde-v-controls">
          <button
            type="button"
            data-testid="viewer-theme-light"
            className={`emde-v-btn${theme === "light" ? " is-active" : ""}`}
            onClick={() => setTheme("light")}
          >
            <Sun size={12.5} />
            <span>浅色</span>
          </button>
          <button
            type="button"
            data-testid="viewer-theme-sepia"
            className={`emde-v-btn${theme === "sepia" ? " is-active" : ""}`}
            onClick={() => setTheme("sepia")}
          >
            <BookOpen size={12.5} />
            <span>护眼</span>
          </button>
          <button
            type="button"
            data-testid="viewer-theme-dark"
            className={`emde-v-btn${theme === "dark" ? " is-active" : ""}`}
            onClick={() => setTheme("dark")}
          >
            <Moon size={12.5} />
            <span>暗色</span>
          </button>
        </div>
      </header>

      <div className="emde-v-body">
        {tocOpen && toc.length > 0 && (
          <aside className="emde-v-toc" data-testid="viewer-toc">
            <div className="emde-v-toc-title">目录大纲</div>
            {toc.map((item) => (
              <button
                key={item.id}
                type="button"
                className="emde-v-toc-item"
                style={{ paddingLeft: `${6 + (item.level - 1) * 12}px` }}
                onClick={() => {
                  document.getElementById(item.id)?.scrollIntoView({ behavior: "smooth" });
                }}
              >
                {item.text}
              </button>
            ))}
          </aside>
        )}

        <main className="emde-v-main">
          <article className="emde-v-article">
            {segments.map((seg, idx) => {
              if (seg.kind === "prose") {
                const html = proseHtmlByIndex.get(idx) ?? "";
                return (
                  <div
                    key={idx}
                    className="emde-v-prose"
                    dangerouslySetInnerHTML={{ __html: html }}
                  />
                );
              }

              if (seg.kind === "annotation") {
                const ann = payload.annotations[seg.annFile];
                if (!ann) {
                  return (
                    <div key={idx} className="emde-v-block">
                      <div className="emde-hex-empty">标注文件未内联：{seg.annFile}</div>
                    </div>
                  );
                }
                return (
                  <div key={idx} className="emde-v-block">
                    <div className="emde-v-block-bar">
                      <span>{seg.alt || seg.annFile}</span>
                      <span>标注</span>
                    </div>
                    <div className="emde-ann-embed-body">
                      <LayeredAnnotationCanvas
                        baseImageUrl={ann.baseImageDataUrl}
                        alt={seg.alt}
                        doc={ann.doc}
                        editable={false}
                        selectedItemId={selectedAnnMap[seg.annFile] ?? null}
                        onSelectItem={(id) =>
                          setSelectedAnnMap((prev) => ({ ...prev, [seg.annFile]: id }))
                        }
                      />
                    </div>
                  </div>
                );
              }

              if (seg.kind === "diagram") {
                const htmlSrc = payload.diagrams[seg.emdeFile];
                if (!htmlSrc) return null;
                return (
                  <div key={idx} className="emde-v-block">
                    <div className="emde-v-block-bar">
                      <span>{seg.alt || seg.emdeFile}</span>
                    </div>
                    <iframe
                      className="emde-v-sandbox-iframe"
                      sandbox="allow-scripts"
                      srcDoc={htmlSrc}
                      title={seg.alt || seg.emdeFile}
                    />
                  </div>
                );
              }

              // Fenced code blocks
              const key = String(seg.fenceIndex);
              if (seg.lang === "hex" || seg.lang === "hexdump") {
                const hexData = payload.hexBlocks[key];
                if (hexData) {
                  return (
                    <div key={idx} className="emde-v-block">
                      <HexViewer analysis={hexData} theme={theme} />
                    </div>
                  );
                }
              }
              if (seg.lang === "hexdiff") {
                const diffData = payload.hexDiffBlocks[key];
                if (diffData) {
                  return (
                    <div key={idx} className="emde-v-block">
                      <HexDiffViewer diff={diffData} theme={theme} />
                    </div>
                  );
                }
              }
              if (seg.lang === "reg" || seg.lang === "register") {
                const regData = payload.regBlocks[key];
                if (regData) {
                  return (
                    <div key={idx} className="emde-v-block">
                      <RegViewer result={regData} theme={theme} readOnly />
                    </div>
                  );
                }
              }
              if (seg.lang === "regdiff") {
                const regDiffData = payload.regDiffBlocks[key];
                if (regDiffData) {
                  return (
                    <div key={idx} className="emde-v-block">
                      <RegDiffViewer diff={regDiffData} theme={theme} />
                    </div>
                  );
                }
              }
              if (seg.lang === "memmap") {
                const mmData = payload.memmapBlocks?.[key];
                if (mmData) {
                  return (
                    <div key={idx} className="emde-v-block">
                      <MemMapViewer result={mmData} />
                    </div>
                  );
                }
              }
              if (seg.lang === "calc") {
                const calcData = payload.calcBlocks?.[key];
                if (calcData) {
                  return (
                    <div key={idx} className="emde-v-block">
                      <CalcViewer result={calcData} readOnly />
                    </div>
                  );
                }
              }
              if (seg.lang === "wavedrom" || seg.lang === "wavejson") {
                return (
                  <div key={idx} className="emde-v-block">
                    <div className="emde-v-block-bar">
                      <span>wavedrom</span>
                    </div>
                    <WaveDromViewer code={seg.code} />
                  </div>
                );
              }
              if (seg.lang === "mermaid" && payload.mermaidSvgs[key]) {
                return (
                  <div key={idx} className="emde-v-block">
                    <div
                      className="emde-v-mermaid-host"
                      dangerouslySetInnerHTML={{ __html: sanitizeInlineSvg(payload.mermaidSvgs[key]) }}
                    />
                  </div>
                );
              }
              if ((seg.lang === "html" || seg.lang === "svg") && /\blive\b/i.test(seg.info)) {
                return (
                  <div key={idx} className="emde-v-block">
                    <div className="emde-v-block-bar">
                      <span>{seg.info}</span>
                    </div>
                    <iframe
                      className="emde-v-sandbox-iframe"
                      sandbox="allow-scripts"
                      srcDoc={seg.code}
                      title={seg.info}
                    />
                  </div>
                );
              }

              return (
                <HighlightedCodeCard
                  key={idx}
                  lang={seg.lang}
                  info={seg.info}
                  code={seg.code}
                  structLayouts={payload.structLayouts[key]}
                />
              );
            })}

            <footer className="emde-v-footer">
              <span>EMDE 离线文档</span>
              <span>{payload.exportedAt}</span>
            </footer>
          </article>
        </main>
      </div>
    </div>
  );
};
