import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { bridge } from "@/services/bridge";
import { computeRelativePath, resolveRelativePath } from "@/utils/path";

export type PdfNormRect = [number, number, number, number]; // [x1, y1, x2, y2] in 0..1000

export interface PdfOutlineItem {
  title: string;
  page: number | null;
  items: PdfOutlineItem[];
}

export interface PdfSearchHit {
  page: number;
  snippet: string;
  matchStart: number;
  matchEnd: number;
}

const ONE_SHOT_BYTE_LIMIT = 4 * 1024 * 1024; // 4 MiB
const MAX_CACHED_PDF_DOCS = 6;
const MAX_CONCURRENT_PDF_RENDERS = 3;

let activePdfRenders = 0;
const pdfRenderWaiters: Array<() => void> = [];

async function acquirePdfRenderSlot(): Promise<void> {
  if (activePdfRenders < MAX_CONCURRENT_PDF_RENDERS) {
    activePdfRenders += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    pdfRenderWaiters.push(resolve);
  });
  activePdfRenders += 1;
}

function releasePdfRenderSlot(): void {
  activePdfRenders = Math.max(0, activePdfRenders - 1);
  const next = pdfRenderWaiters.shift();
  if (next) next();
}

interface CachedPdfEntry {
  key: string;
  relPath: string;
  doc: PDFDocumentProxy;
  handleToClose: string | null;
  lastUsed: number;
  pinCount: number;
}

export function pinPdfDocument(doc: PDFDocumentProxy | null | undefined): void {
  if (!doc) return;
  for (const entry of docCache.values()) {
    if (entry.doc === doc) {
      entry.pinCount += 1;
      entry.lastUsed = ++cacheTick;
      return;
    }
  }
}

export function unpinPdfDocument(doc: PDFDocumentProxy | null | undefined): void {
  if (!doc) return;
  for (const entry of docCache.values()) {
    if (entry.doc === doc) {
      entry.pinCount = Math.max(0, entry.pinCount - 1);
      return;
    }
  }
}

type PdfJsModule = typeof import("pdfjs-dist");

let pdfjsPromise: Promise<PdfJsModule> | null = null;
let cacheTick = 0;
let cacheEpoch = 0;
let activeWorkspaceNamespace = "";
const docCache = new Map<string, CachedPdfEntry>();
const pendingLoads = new Map<string, Promise<CachedPdfEntry>>();

function makeCacheKey(resolved: string): string {
  return `${activeWorkspaceNamespace}::${resolved}`;
}

export function setPdfCacheNamespace(workspaceRoot: string | null | undefined): void {
  const next = (workspaceRoot ?? "").trim().replace(/\\/g, "/").toLowerCase();
  if (next !== activeWorkspaceNamespace) {
    clearPdfDocumentCache();
    activeWorkspaceNamespace = next;
  }
}

export function invalidatePdfCachePaths(relPaths: string[]): void {
  if (relPaths.length === 0) return;
  const targets = new Set(
    relPaths
      .filter((p) => /\.pdf$/i.test(p))
      .map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase())
  );
  if (targets.size === 0) return;
  for (const [key, entry] of Array.from(docCache.entries())) {
    const norm = entry.relPath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    if (targets.has(norm)) {
      docCache.delete(key);
      void entry.doc.destroy().catch(() => {});
      if (entry.handleToClose) {
        void bridge.closeBinarySource(entry.handleToClose).catch(() => {});
      }
    }
  }
}

async function getPdfJs(): Promise<PdfJsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist").then((mod) => {
      if (typeof window !== "undefined") {
        mod.GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.min.mjs";
      }
      return mod;
    });
  }
  return pdfjsPromise;
}

function evictOldestIfNeeded(): void {
  while (docCache.size >= MAX_CACHED_PDF_DOCS) {
    let oldestKey: string | null = null;
    let oldestTick = Infinity;
    for (const [k, entry] of docCache) {
      if (entry.pinCount > 0) continue;
      if (entry.lastUsed < oldestTick) {
        oldestTick = entry.lastUsed;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    const evicted = docCache.get(oldestKey);
    docCache.delete(oldestKey);
    if (evicted) {
      void evicted.doc.destroy().catch(() => {});
      if (evicted.handleToClose) {
        void bridge.closeBinarySource(evicted.handleToClose).catch(() => {});
      }
    }
  }
}

export function clearPdfDocumentCache(): void {
  cacheEpoch += 1;
  for (const entry of docCache.values()) {
    void entry.doc.destroy().catch(() => {});
    if (entry.handleToClose) {
      void bridge.closeBinarySource(entry.handleToClose).catch(() => {});
    }
  }
  docCache.clear();
  pendingLoads.clear();
}

export function resolvePdfWorkspacePath(
  currentDocPath: string | null,
  rawPdfPath: string
): string {
  const clean = decodeURIComponent(rawPdfPath.split("#")[0].split("?")[0]).trim();
  return resolveRelativePath(currentDocPath, clean);
}

export function formatPdfFragmentSrc(
  baseSrc: string,
  page: number,
  rect?: PdfNormRect | null
): string {
  const p = Math.max(1, Math.round(page));
  if (rect) {
    const [x1, y1, x2, y2] = rect.map((v) => Math.max(0, Math.min(1000, Math.round(v))));
    return `${baseSrc}#page=${p}&rect=${x1},${y1},${x2},${y2}`;
  }
  return `${baseSrc}#page=${p}`;
}

/**
 * Compute the best Markdown link path from the currently open Markdown file (`activeDocPath`)
 * to a workspace PDF (`resolvedPdfRelPath`), e.g. `../datasheets/STM32F407_Excerpt.pdf`.
 */
export function formatPdfLinkPathForDoc(
  activeDocPath: string | null | undefined,
  resolvedPdfRelPath: string
): string {
  return computeRelativePath(activeDocPath, resolvedPdfRelPath);
}

export async function loadPdfDocument(
  currentDocPath: string | null,
  rawPdfPath: string
): Promise<{ doc: PDFDocumentProxy; numPages: number; relPath: string }> {
  const resolved = resolvePdfWorkspacePath(currentDocPath, rawPdfPath);
  const cacheKey = makeCacheKey(resolved);
  const existing = docCache.get(cacheKey);
  if (existing) {
    existing.lastUsed = ++cacheTick;
    return { doc: existing.doc, numPages: existing.doc.numPages, relPath: existing.relPath };
  }

  const startEpoch = cacheEpoch;
  let inflight = pendingLoads.get(cacheKey);
  if (!inflight) {
    inflight = (async () => {
      const pdfjs = await getPdfJs();
      const info = await bridge.openBinarySource(resolved);
      let handleToClose: string | null = info.handle;
      try {
        let doc: PDFDocumentProxy;
        if (info.size <= ONE_SHOT_BYTE_LIMIT) {
          const bytes = await bridge.readBinarySlice(info.handle, 0, info.size);
          await bridge.closeBinarySource(info.handle).catch(() => {});
          handleToClose = null;
          const task = pdfjs.getDocument({
            data: bytes,
            useSystemFonts: true,
            isEvalSupported: false,
          });
          doc = await task.promise;
        } else {
          // Stream large (>4 MiB) datasheet manuals on demand via Rust Raw Response slicing
          const handle = info.handle;
          class EmdeBinaryRangeTransport extends pdfjs.PDFDataRangeTransport {
            override requestDataRange(begin: number, end: number): void {
              const len = Math.max(0, end - begin);
              void bridge
                .readBinarySlice(handle, begin, len)
                .then((chunk) => {
                  this.onDataRange(begin, chunk);
                })
                .catch(() => {
                  this.abort();
                });
            }
          }
          const transport = new EmdeBinaryRangeTransport(info.size, null);
          const task = pdfjs.getDocument({
            range: transport,
            length: info.size,
            rangeChunkSize: 256 * 1024,
            useSystemFonts: true,
            isEvalSupported: false,
          });
          doc = await task.promise;
        }

        if (startEpoch !== cacheEpoch) {
          void doc.destroy().catch(() => {});
          if (handleToClose) {
            void bridge.closeBinarySource(handleToClose).catch(() => {});
          }
          throw new Error("工作区已切换，PDF 加载已取消");
        }

        evictOldestIfNeeded();
        const entry: CachedPdfEntry = {
          key: cacheKey,
          relPath: info.relPath,
          doc,
          handleToClose,
          lastUsed: ++cacheTick,
          pinCount: 0,
        };
        docCache.set(cacheKey, entry);
        return entry;
      } catch (err) {
        if (handleToClose) {
          void bridge.closeBinarySource(handleToClose).catch(() => {});
        }
        throw err;
      } finally {
        pendingLoads.delete(cacheKey);
      }
    })();
    pendingLoads.set(cacheKey, inflight);
  }

  const loaded = await inflight;
  loaded.lastUsed = ++cacheTick;
  return { doc: loaded.doc, numPages: loaded.doc.numPages, relPath: loaded.relPath };
}

export interface RenderedPdfMetrics {
  cssWidth: number;
  cssHeight: number;
  numPages: number;
  clampedPage: number;
}

/**
 * Render either a normalized `0..1000` rectangular crop or the full PDF page onto `targetCanvas`
 * at crisp HiDPI resolution, returning layout metrics and a cancellation handle.
 */
export async function renderPdfToCanvas(params: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  rect?: PdfNormRect | null;
  targetCanvas: HTMLCanvasElement;
  targetCssWidth: number;
  dpr?: number;
  onTask?: (task: RenderTask | null) => void;
}): Promise<RenderedPdfMetrics> {
  const { doc, targetCanvas, targetCssWidth, rect, onTask } = params;
  await acquirePdfRenderSlot();
  try {
    const clampedPage = Math.max(1, Math.min(doc.numPages, Math.round(params.pageNumber)));
    const page = await doc.getPage(clampedPage);
    const baseViewport = page.getViewport({ scale: 1 });

    const dpr = Math.min(
      2.5,
      Math.max(1, params.dpr ?? (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1))
    );

    // Normalized 0..1000 rectangle (top-left origin)
    let nx1 = 0;
    let ny1 = 0;
    let nx2 = 1;
    let ny2 = 1;
    if (rect && rect.length === 4) {
      const [rx1, ry1, rx2, ry2] = rect;
      const cx1 = Math.max(0, Math.min(1000, rx1)) / 1000;
      const cy1 = Math.max(0, Math.min(1000, ry1)) / 1000;
      const cx2 = Math.max(0, Math.min(1000, rx2)) / 1000;
      const cy2 = Math.max(0, Math.min(1000, ry2)) / 1000;
      if (cx2 > cx1 + 0.005 && cy2 > cy1 + 0.005) {
        nx1 = cx1;
        ny1 = cy1;
        nx2 = cx2;
        ny2 = cy2;
      }
    }

    const cropPtW = baseViewport.width * (nx2 - nx1);
    const cropPtH = baseViewport.height * (ny2 - ny1);
    const cssWidth = Math.max(160, Math.round(targetCssWidth));
    const cssScale = cssWidth / Math.max(1, cropPtW);
    const cssHeight = Math.max(48, Math.round(cropPtH * cssScale));

    const renderScale = cssScale * dpr;
    const scaledViewport = page.getViewport({ scale: renderScale });

    const pixelW = Math.max(1, Math.round(cssWidth * dpr));
    const pixelH = Math.max(1, Math.round(cssHeight * dpr));

    targetCanvas.width = pixelW;
    targetCanvas.height = pixelH;
    targetCanvas.style.width = `${cssWidth}px`;
    targetCanvas.style.height = `${cssHeight}px`;

    const ctx = targetCanvas.getContext("2d");
    if (!ctx) {
      throw new Error("无法创建 PDF Canvas 2D 上下文");
    }

    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, pixelW, pixelH);

    const offsetX = -(nx1 * scaledViewport.width);
    const offsetY = -(ny1 * scaledViewport.height);
    const task = page.render({
      canvasContext: ctx,
      canvas: targetCanvas,
      viewport: scaledViewport,
      transform: [1, 0, 0, 1, offsetX, offsetY],
    });
    onTask?.(task);
    try {
      await task.promise;
    } finally {
      onTask?.(null);
      ctx.restore();
    }

    return {
      cssWidth,
      cssHeight,
      numPages: doc.numPages,
      clampedPage,
    };
  } finally {
    releasePdfRenderSlot();
  }
}

/**
 * Render a cropped slice (or full page) into a crisp offscreen HiDPI PNG data URL
 * suitable for full-screen Lightbox inspection.
 */
export async function renderPdfCropToDataUrl(params: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  rect?: PdfNormRect | null;
  targetCssWidth?: number;
}): Promise<string> {
  const canvas = document.createElement("canvas");
  try {
    await renderPdfToCanvas({
      doc: params.doc,
      pageNumber: params.pageNumber,
      rect: params.rect ?? null,
      targetCanvas: canvas,
      targetCssWidth: params.targetCssWidth ?? 1280,
      dpr: 2,
    });
    return canvas.toDataURL("image/png");
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/* ==================== Outline (Bookmarks), TextLayer & Full-Text Search ==================== */

const outlineCache = new WeakMap<PDFDocumentProxy, PdfOutlineItem[]>();
const pageTextCache = new WeakMap<PDFDocumentProxy, Map<number, string>>();

async function resolveDestPageNumber(
  doc: PDFDocumentProxy,
  dest: string | unknown[] | null | undefined
): Promise<number | null> {
  if (!dest) return null;
  try {
    const resolved = typeof dest === "string" ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(resolved) || resolved.length === 0) return null;
    const ref = resolved[0];
    if (typeof ref === "number") {
      return ref + 1;
    }
    if (ref && typeof ref === "object") {
      const idx = await doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
      return idx + 1;
    }
  } catch {
    // ignore unresolved bookmark destination
  }
  return null;
}

type RawOutlineNode = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>> extends
  | Array<infer U>
  | null
  ? U
  : never;

async function convertOutlineNodes(
  doc: PDFDocumentProxy,
  nodes: RawOutlineNode[] | null | undefined
): Promise<PdfOutlineItem[]> {
  if (!nodes || nodes.length === 0) return [];
  const out: PdfOutlineItem[] = [];
  for (const node of nodes) {
    const page = await resolveDestPageNumber(doc, node.dest);
    const children = await convertOutlineNodes(doc, node.items as RawOutlineNode[] | undefined);
    out.push({
      title: (node.title || "").trim() || "(未命名章节)",
      page,
      items: children,
    });
  }
  return out;
}

/**
 * Extract PDF bookmark/outline tree with resolved 1-based page numbers (cached per doc).
 */
export async function loadPdfOutline(doc: PDFDocumentProxy): Promise<PdfOutlineItem[]> {
  const cached = outlineCache.get(doc);
  if (cached) return cached;
  try {
    const raw = await doc.getOutline();
    const converted = await convertOutlineNodes(doc, raw);
    outlineCache.set(doc, converted);
    return converted;
  } catch {
    outlineCache.set(doc, []);
    return [];
  }
}

async function getPageSearchText(doc: PDFDocumentProxy, pageNum: number): Promise<string> {
  let map = pageTextCache.get(doc);
  if (!map) {
    map = new Map<number, string>();
    pageTextCache.set(doc, map);
  }
  const existing = map.get(pageNum);
  if (existing !== undefined) return existing;
  const page = await doc.getPage(pageNum);
  try {
    const content = await page.getTextContent();
    const parts: string[] = [];
    for (const item of content.items) {
      if ("str" in item && typeof item.str === "string") {
        parts.push(item.str);
        if ("hasEOL" in item && item.hasEOL) parts.push("\n");
        else parts.push(" ");
      }
    }
    const joined = parts.join("").replace(/[ \t]+/g, " ");
    map.set(pageNum, joined);
    return joined;
  } finally {
    try {
      page.cleanup();
    } catch {
      // ignore cleanup errors on already-released page
    }
  }
}

/**
 * Progressive, cancellable full-text search across a PDF datasheet.
 * Uses a per-document WeakMap text cache so repeat searches are instant.
 */
export async function searchPdfDocument(params: {
  doc: PDFDocumentProxy;
  query: string;
  maxHits?: number;
  isCancelled: () => boolean;
  onProgress?: (scanned: number, total: number, hits: PdfSearchHit[]) => void;
}): Promise<PdfSearchHit[]> {
  const { doc, isCancelled, onProgress } = params;
  const needle = params.query.trim().toLowerCase();
  const maxHits = params.maxHits ?? 120;
  if (!needle) return [];

  const hits: PdfSearchHit[] = [];
  const total = doc.numPages;

  for (let p = 1; p <= total; p++) {
    if (isCancelled()) return hits;
    let text = "";
    try {
      text = await getPageSearchText(doc, p);
    } catch {
      continue;
    }
    if (isCancelled()) return hits;

    const lower = text.toLowerCase();
    let fromIdx = 0;
    while (hits.length < maxHits) {
      const idx = lower.indexOf(needle, fromIdx);
      if (idx < 0) break;
      const snipStart = Math.max(0, idx - 28);
      const snipEnd = Math.min(text.length, idx + needle.length + 44);
      const prefix = snipStart > 0 ? "…" : "";
      const suffix = snipEnd < text.length ? "…" : "";
      const rawSnip = text.slice(snipStart, snipEnd).replace(/\s+/g, " ");
      const snippet = `${prefix}${rawSnip}${suffix}`;
      const matchInRaw = rawSnip.toLowerCase().indexOf(needle);
      const matchStart = matchInRaw >= 0 ? prefix.length + matchInRaw : 0;
      const matchEnd = matchInRaw >= 0 ? matchStart + needle.length : 0;
      hits.push({
        page: p,
        snippet,
        matchStart,
        matchEnd,
      });
      fromIdx = idx + Math.max(1, needle.length);
    }

    if (p === total || p % 5 === 0 || hits.length >= maxHits) {
      onProgress?.(p, total, [...hits]);
    }
    if (hits.length >= maxHits) break;
  }

  return hits;
}

/**
 * Incrementally update search-term `<mark>` highlights on an already-rendered PDF TextLayer
 * without re-rendering the HiDPI PDF canvas or rebuilding PDF.js TextLayer DOM nodes.
 */
export function applyPdfTextLayerHighlight(container: HTMLElement, query?: string): void {
  const q = query?.trim().toLowerCase() ?? "";
  const spans = container.querySelectorAll<HTMLSpanElement>("span");
  for (const span of spans) {
    const raw = span.dataset.rawText ?? span.textContent ?? "";
    if (span.dataset.rawText === undefined) {
      span.dataset.rawText = raw;
    }
    if (!q) {
      if (span.firstElementChild) {
        span.textContent = raw;
      }
      continue;
    }
    const lower = raw.toLowerCase();
    if (!lower.includes(q)) {
      if (span.firstElementChild) {
        span.textContent = raw;
      }
      continue;
    }
    span.textContent = "";
    let cursor = 0;
    while (cursor < raw.length) {
      const hit = lower.indexOf(q, cursor);
      if (hit < 0) {
        span.appendChild(document.createTextNode(raw.slice(cursor)));
        break;
      }
      if (hit > cursor) {
        span.appendChild(document.createTextNode(raw.slice(cursor, hit)));
      }
      const mark = document.createElement("mark");
      mark.className = "emde-pdf-text-hit";
      mark.textContent = raw.slice(hit, hit + q.length);
      span.appendChild(mark);
      cursor = hit + q.length;
    }
  }
}

/**
 * Render an aligned selectable PDF TextLayer over the rendered page canvas,
 * optionally highlighting search matches safely via DOM APIs (zero innerHTML).
 */
export async function renderPdfTextLayer(params: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  container: HTMLElement;
  targetCssWidth: number;
  highlightQuery?: string;
  isCancelled?: () => boolean;
}): Promise<{ cancel: () => void }> {
  const { doc, pageNumber, container, targetCssWidth, highlightQuery, isCancelled } = params;
  let activeLayer: { cancel: () => void } | null = null;
  let localCancelled = false;

  const cancelled = () => localCancelled || Boolean(isCancelled?.());

  const run = async () => {
    const pdfjs = await getPdfJs();
    if (cancelled()) return;
    const clampedPage = Math.max(1, Math.min(doc.numPages, Math.round(pageNumber)));
    const page: PDFPageProxy = await doc.getPage(clampedPage);
    if (cancelled()) return;
    const baseViewport = page.getViewport({ scale: 1 });
    const cssWidth = Math.max(160, Math.round(targetCssWidth));
    const cssScale = cssWidth / Math.max(1, baseViewport.width);
    const cssViewport = page.getViewport({ scale: cssScale });
    const textContent = await page.getTextContent();
    if (cancelled()) return;

    container.textContent = "";
    container.style.setProperty("--total-scale-factor", String(cssScale));
    container.style.setProperty("--scale-factor", String(cssScale));
    container.style.width = `${cssWidth}px`;
    container.style.height = `${Math.max(48, Math.round(cssViewport.height))}px`;

    const layer = new pdfjs.TextLayer({
      textContentSource: textContent,
      container,
      viewport: cssViewport,
    });
    activeLayer = layer;
    await layer.render();
    if (cancelled()) return;

    if (highlightQuery?.trim()) {
      applyPdfTextLayerHighlight(container, highlightQuery);
    }
  };

  void run().catch(() => {
    // Ignore cancellation or unsupported font text-layer noise
  });

  return {
    cancel: () => {
      localCancelled = true;
      try {
        activeLayer?.cancel();
      } catch {
        // ignore
      }
      activeLayer = null;
    },
  };
}
