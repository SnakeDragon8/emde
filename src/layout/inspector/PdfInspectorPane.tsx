import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Crop,
  Link2,
  ListTree,
  Maximize2,
  Minimize2,
  Moon,
  Plus,
  Search,
  Sun,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  applyPdfTextLayerHighlight,
  formatPdfFragmentSrc,
  formatPdfLinkPathForDoc,
  loadPdfDocument,
  loadPdfOutline,
  pinPdfDocument,
  renderPdfTextLayer,
  renderPdfToCanvas,
  searchPdfDocument,
  unpinPdfDocument,
  type PdfNormRect,
  type PdfOutlineItem,
  type PdfSearchHit,
} from "@/services/pdfRuntime";

export interface PdfInspectorPaneProps {
  src: string;
  docPath: string | null;
  activeDocPath?: string | null;
  isExpandedWidth?: boolean;
  onToggleExpandWidth?: () => void;
  title?: string;
  page: number;
  rect?: PdfNormRect | null;
  onUpdateCrop?: (page: number, rect: PdfNormRect | null) => void;
  onInsertExcerpt?: (markdownSrc: string, alt: string) => void;
  onInsertPageLink?: (label: string, href: string) => void;
}

interface DragState {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
}

interface FlatOutlineRow {
  title: string;
  page: number | null;
  depth: number;
  key: string;
}

function flattenOutline(items: PdfOutlineItem[], depth = 0, prefix = ""): FlatOutlineRow[] {
  const rows: FlatOutlineRow[] = [];
  items.forEach((item, idx) => {
    const key = `${prefix}${idx}`;
    rows.push({ title: item.title, page: item.page, depth, key });
    if (item.items.length > 0) {
      rows.push(...flattenOutline(item.items, depth + 1, `${key}.`));
    }
  });
  return rows;
}

function stripPdfExt(fileName: string): string {
  return fileName.replace(/\.pdf$/i, "");
}

export const PdfInspectorPane: React.FC<PdfInspectorPaneProps> = ({
  src,
  docPath,
  activeDocPath = null,
  isExpandedWidth = false,
  onToggleExpandWidth,
  title,
  page: initialPage,
  rect: initialRect = null,
  onUpdateCrop,
  onInsertExcerpt,
  onInsertPageLink,
}) => {
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [resolvedRelPath, setResolvedRelPath] = useState<string>(src);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(Math.max(1, initialPage));
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;
  const [pageInput, setPageInput] = useState(String(Math.max(1, initialPage)));
  const [zoom, setZoom] = useState(1);
  const [stageWidth, setStageWidth] = useState(0);
  const [darkAdapt, setDarkAdapt] = useState(true);
  const [cropMode, setCropMode] = useState(false);
  const [draftRect, setDraftRect] = useState<PdfNormRect | null>(initialRect);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Outline / Bookmarks drawer state
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineItems, setOutlineItems] = useState<PdfOutlineItem[]>([]);
  const [outlineLoaded, setOutlineLoaded] = useState(false);

  // Full-document progressive search state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<PdfSearchHit[]>([]);
  const [activeHitIdx, setActiveHitIdx] = useState(-1);
  const [searchProgress, setSearchProgress] = useState<{ scanned: number; total: number } | null>(
    null
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const textLayerCancelRef = useRef<(() => void) | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const wheelCooldownRef = useRef<number>(0);
  const shouldScrollSpotlightRef = useRef<boolean>(Boolean(initialRect));

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
    };
  }, []);

  // Sync incoming selection props when clicking a different PDF slice or link
  useEffect(() => {
    const p = Math.max(1, initialPage);
    setCurrentPage(p);
    setPageInput(String(p));
    setDraftRect(initialRect ?? null);
    setCropMode(false);
    setDrag(null);
    shouldScrollSpotlightRef.current = Boolean(initialRect);
  }, [src, initialPage, initialRect]);

  // Observe right sidebar width changes so expanding/resizing rerenders crisp HiDPI canvas
  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    setStageWidth(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect.width ?? el.clientWidth);
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        setStageWidth((prev) => (Math.abs(prev - w) >= 12 ? w : prev));
      }, 120);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
    };
  }, []);

  // Load PDF document lazily via Rust binary transport
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPdfDoc(null);
    setOutlineItems([]);
    setOutlineLoaded(false);
    setSearchHits([]);
    setActiveHitIdx(-1);

    let pinnedDoc: PDFDocumentProxy | null = null;
    void loadPdfDocument(docPath, src)
      .then((loaded) => {
        if (cancelled) return;
        pinnedDoc = loaded.doc;
        pinPdfDocument(loaded.doc);
        setPdfDoc(loaded.doc);
        setResolvedRelPath(loaded.relPath);
        setNumPages(loaded.numPages);
        const clamped = Math.max(1, Math.min(loaded.numPages, currentPageRef.current));
        setCurrentPage(clamped);
        setPageInput(String(clamped));
        setLoading(false);
        void loadPdfOutline(loaded.doc).then((items) => {
          if (cancelled) return;
          setOutlineItems(items);
          setOutlineLoaded(true);
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      unpinPdfDocument(pinnedDoc);
    };
  }, [docPath, src]);

  // Focus search input cleanly when search bar opens (paired rAF cancellation)
  useEffect(() => {
    if (!searchOpen) return;
    const rafId = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [searchOpen]);

  // Progressive full-document search when query changes
  useEffect(() => {
    const q = searchQuery.trim();
    if (!pdfDoc || !q) {
      setSearchHits([]);
      setActiveHitIdx(-1);
      setSearchProgress(null);
      return;
    }
    let cancelled = false;
    setSearchProgress({ scanned: 0, total: pdfDoc.numPages });
    const timer = window.setTimeout(() => {
      void searchPdfDocument({
        doc: pdfDoc,
        query: q,
        maxHits: 120,
        isCancelled: () => cancelled,
        onProgress: (scanned, total, hits) => {
          if (cancelled) return;
          setSearchHits(hits);
          setSearchProgress(scanned < total ? { scanned, total } : null);
        },
      }).then((finalHits) => {
        if (cancelled) return;
        setSearchHits(finalHits);
        setSearchProgress(null);
        if (finalHits.length > 0) {
          setActiveHitIdx(0);
          const firstPage = finalHits[0].page;
          setCurrentPage(firstPage);
          setPageInput(String(firstPage));
        } else {
          setActiveHitIdx(-1);
        }
      });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pdfDoc, searchQuery]);

  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const draftRectRef = useRef(draftRect);
  draftRectRef.current = draftRect;
  const dragRafRef = useRef<number | null>(null);
  const pendingDragPtRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    return () => {
      if (dragRafRef.current !== null) {
        window.cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
    };
  }, []);

  // Render active page canvas + aligned selectable TextLayer (NEVER re-runs on search typing or crop updates)
  useEffect(() => {
    if (!pdfDoc || !canvasRef.current || !stageRef.current) return;
    let cancelled = false;
    if (renderTaskRef.current) {
      try {
        renderTaskRef.current.cancel();
      } catch {
        // ignore
      }
      renderTaskRef.current = null;
    }
    textLayerCancelRef.current?.();
    textLayerCancelRef.current = null;

    const measuredWidth = stageWidth || stageRef.current.clientWidth || 340;
    const baseWidth = Math.max(240, measuredWidth - 28);
    const targetWidth = Math.round(baseWidth * zoom);

    void renderPdfToCanvas({
      doc: pdfDoc,
      pageNumber: currentPage,
      rect: null,
      targetCanvas: canvasRef.current,
      targetCssWidth: targetWidth,
      onTask: (t) => {
        renderTaskRef.current = t;
      },
    })
      .then((metrics) => {
        if (cancelled) return;
        if (textLayerRef.current) {
          void renderPdfTextLayer({
            doc: pdfDoc,
            pageNumber: currentPage,
            container: textLayerRef.current,
            targetCssWidth: metrics.cssWidth,
            highlightQuery: searchOpenRef.current ? searchQueryRef.current : undefined,
            isCancelled: () => cancelled,
          }).then((handle) => {
            if (cancelled) handle.cancel();
            else textLayerCancelRef.current = handle.cancel;
          });
        }
        const rect = draftRectRef.current;
        if (shouldScrollSpotlightRef.current && rect && stageRef.current) {
          shouldScrollSpotlightRef.current = false;
          const midY = ((rect[1] + rect[3]) / 2000) * metrics.cssHeight;
          const targetTop = Math.max(0, midY - stageRef.current.clientHeight * 0.42);
          stageRef.current.scrollTo({ top: targetTop, behavior: "smooth" });
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (!/RenderingCancelledException/i.test(msg)) {
          setError(msg);
        }
      });

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // ignore
        }
        renderTaskRef.current = null;
      }
      textLayerCancelRef.current?.();
      textLayerCancelRef.current = null;
    };
  }, [pdfDoc, currentPage, zoom, stageWidth]);

  // Lightweight in-place DOM search highlight pass (zero PDF canvas re-render while typing)
  useEffect(() => {
    if (!textLayerRef.current) return;
    applyPdfTextLayerHighlight(textLayerRef.current, searchOpen ? searchQuery : undefined);
  }, [searchOpen, searchQuery]);

  const goToPage = useCallback(
    (next: number) => {
      if (numPages <= 0) return;
      const clamped = Math.max(1, Math.min(numPages, Math.round(next)));
      setCurrentPage(clamped);
      setPageInput(String(clamped));
      if (stageRef.current) {
        stageRef.current.scrollTop = 0;
      }
    },
    [numPages]
  );

  const stepSearchHit = useCallback(
    (delta: number) => {
      if (searchHits.length === 0) return;
      const nextIdx = (activeHitIdx + delta + searchHits.length) % searchHits.length;
      setActiveHitIdx(nextIdx);
      goToPage(searchHits[nextIdx].page);
    },
    [searchHits, activeHitIdx, goToPage]
  );

  // Keyboard shortcuts inside PDF workbench: Ctrl+F search, Esc cancel crop/search, Left/Right paging
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      const isInput = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA";

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        setSearchOpen(true);
        setOutlineOpen(false);
        window.requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return;
      }
      if (e.key === "Escape") {
        if (cropMode) {
          e.preventDefault();
          setCropMode(false);
          setDrag(null);
          return;
        }
        if (searchOpen) {
          e.preventDefault();
          setSearchOpen(false);
          return;
        }
        if (outlineOpen) {
          e.preventDefault();
          setOutlineOpen(false);
          return;
        }
      }
      if (!isInput && e.key === "ArrowLeft") {
        e.preventDefault();
        goToPage(currentPage - 1);
      } else if (!isInput && e.key === "ArrowRight") {
        e.preventDefault();
        goToPage(currentPage + 1);
      }
    },
    [cropMode, searchOpen, outlineOpen, currentPage, goToPage]
  );

  // Ctrl+Wheel smooth zoom + gentle edge-scroll paging
  const handleStageWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.15 : -0.15;
        setZoom((z) => Math.max(0.55, Math.min(2.6, Number((z + delta).toFixed(2)))));
        return;
      }
      const el = stageRef.current;
      if (!el || numPages <= 1 || Math.abs(e.deltaY) < 18) return;
      const now = Date.now();
      if (now < wheelCooldownRef.current) return;
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
      const atTop = el.scrollTop <= 2;
      if (e.deltaY > 0 && atBottom && currentPage < numPages) {
        wheelCooldownRef.current = now + 360;
        goToPage(currentPage + 1);
      } else if (e.deltaY < 0 && atTop && currentPage > 1) {
        wheelCooldownRef.current = now + 360;
        goToPage(currentPage - 1);
      }
    },
    [numPages, currentPage, goToPage]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!cropMode || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(1000, ((e.clientX - rect.left) / rect.width) * 1000));
    const y = Math.max(0, Math.min(1000, ((e.clientY - rect.top) / rect.height) * 1000));
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ startX: x, startY: y, curX: x, curY: y });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(1000, ((e.clientX - rect.left) / rect.width) * 1000));
    const y = Math.max(0, Math.min(1000, ((e.clientY - rect.top) / rect.height) * 1000));
    pendingDragPtRef.current = { x, y };
    if (dragRafRef.current === null) {
      dragRafRef.current = window.requestAnimationFrame(() => {
        dragRafRef.current = null;
        const pt = pendingDragPtRef.current;
        if (!pt) return;
        setDrag((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
      });
    }
  };

  const handlePointerUp = () => {
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    if (!drag) return;
    const lastPt = pendingDragPtRef.current;
    pendingDragPtRef.current = null;
    const endX = lastPt ? lastPt.x : drag.curX;
    const endY = lastPt ? lastPt.y : drag.curY;
    const x1 = Math.round(Math.min(drag.startX, endX));
    const y1 = Math.round(Math.min(drag.startY, endY));
    const x2 = Math.round(Math.max(drag.startX, endX));
    const y2 = Math.round(Math.max(drag.startY, endY));
    setDrag(null);
    if (x2 - x1 >= 15 && y2 - y1 >= 15) {
      setDraftRect([x1, y1, x2, y2]);
    }
  };

  const activeBox: PdfNormRect | null = drag
    ? [
        Math.min(drag.startX, drag.curX),
        Math.min(drag.startY, drag.curY),
        Math.max(drag.startX, drag.curX),
        Math.max(drag.startY, drag.curY),
      ]
    : draftRect;

  const fileName = decodeURIComponent(resolvedRelPath.replace(/\\/g, "/").split("/").pop() || src);
  const shortDocName = stripPdfExt(fileName);
  const markdownPdfPath = useMemo(
    () => formatPdfLinkPathForDoc(activeDocPath, resolvedRelPath),
    [activeDocPath, resolvedRelPath]
  );

  const flatOutline = useMemo(() => flattenOutline(outlineItems), [outlineItems]);

  const handleCopyMarkdown = () => {
    const label = title && title !== fileName ? title : `${shortDocName} P.${currentPage}`;
    const ref = `![${label}](${formatPdfFragmentSrc(markdownPdfPath, currentPage, draftRect)})`;
    void navigator.clipboard?.writeText(ref).catch(() => {});
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopied(false);
    }, 1200);
  };

  const handleInsertSliceIntoDoc = () => {
    if (!onInsertExcerpt || !draftRect) return;
    const label = `${shortDocName} P.${currentPage}`;
    const fragSrc = formatPdfFragmentSrc(markdownPdfPath, currentPage, draftRect);
    onInsertExcerpt(fragSrc, label);
    setCropMode(false);
  };

  const handleInsertCurrentPageLink = () => {
    if (!onInsertPageLink) return;
    const label = `${shortDocName} P.${currentPage}`;
    const href = formatPdfFragmentSrc(markdownPdfPath, currentPage, null);
    onInsertPageLink(label, href);
  };

  const showDock = cropMode || Boolean(draftRect);

  return (
    <div
      ref={rootRef}
      className="emde-pdf-inspector"
      data-testid="pdf-inspector-pane"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      {/* Row 1: Filename & Workbench Mode Controls */}
      <div className="emde-pdf-wb-head">
        <span className="emde-pdf-insp-name" title={resolvedRelPath}>
          {fileName}
        </span>
        <div className="emde-pdf-insp-controls">
          <button
            type="button"
            className={`emde-pdf-insp-btn${outlineOpen ? " is-active" : ""}`}
            data-testid="pdf-outline-btn"
            onClick={() => {
              setOutlineOpen((v) => !v);
              setSearchOpen(false);
            }}
            title={
              outlineLoaded
                ? outlineItems.length > 0
                  ? `目录大纲（${flatOutline.length} 项）`
                  : "此 PDF 无内置书签目录"
                : "目录大纲"
            }
          >
            <ListTree size={13} />
          </button>
          <button
            type="button"
            className={`emde-pdf-insp-btn${searchOpen ? " is-active" : ""}`}
            data-testid="pdf-search-btn"
            onClick={() => {
              const next = !searchOpen;
              setSearchOpen(next);
              if (next) {
                setOutlineOpen(false);
              }
            }}
            title="在手册中搜索关键词 (Ctrl+F)"
          >
            <Search size={13} />
          </button>
          <button
            type="button"
            className="emde-pdf-insp-btn emde-pdf-dark-only"
            data-testid="pdf-dark-adapt-btn"
            onClick={() => setDarkAdapt((v) => !v)}
            title={darkAdapt ? "切换为纸面原色" : "切换为暗色护眼反色"}
          >
            {darkAdapt ? <Sun size={13} /> : <Moon size={13} />}
          </button>
          <button
            type="button"
            className={`emde-pdf-insp-btn${cropMode ? " is-active" : ""}`}
            data-testid="pdf-crop-mode-btn"
            onClick={() => {
              setCropMode((v) => !v);
              setDrag(null);
            }}
            title="拖拽框选 PDF 切片插入文档"
          >
            <Crop size={13} />
            <span>框选</span>
          </button>
          {onToggleExpandWidth && (
            <button
              type="button"
              className="emde-pdf-insp-btn"
              onClick={onToggleExpandWidth}
              title={isExpandedWidth ? "恢复标准侧栏宽度" : "加宽侧栏阅读手册"}
            >
              {isExpandedWidth ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          )}
        </div>
      </div>

      {/* Row 2: Page Navigation, Zoom & Quick Page Link */}
      <div className="emde-pdf-wb-nav">
        <div className="emde-pdf-insp-controls">
          <button
            type="button"
            className="emde-pdf-insp-btn"
            disabled={currentPage <= 1}
            onClick={() => goToPage(currentPage - 1)}
            title="上一页 (←)"
          >
            <ChevronLeft size={13} />
          </button>
          <form
            className="emde-pdf-page-form"
            onSubmit={(e) => {
              e.preventDefault();
              const parsed = Number(pageInput);
              if (Number.isFinite(parsed)) goToPage(parsed);
            }}
          >
            <input
              type="text"
              className="emde-pdf-page-input"
              value={pageInput}
              aria-label="PDF 页码"
              onChange={(e) => setPageInput(e.target.value)}
              onBlur={() => {
                const parsed = Number(pageInput);
                if (Number.isFinite(parsed)) goToPage(parsed);
                else setPageInput(String(currentPage));
              }}
            />
            <span className="emde-pdf-page-total">/ {numPages || "–"}</span>
          </form>
          <button
            type="button"
            className="emde-pdf-insp-btn"
            disabled={numPages <= 0 || currentPage >= numPages}
            onClick={() => goToPage(currentPage + 1)}
            title="下一页 (→)"
          >
            <ChevronRight size={13} />
          </button>
        </div>

        <div className="emde-pdf-insp-controls">
          <button
            type="button"
            className="emde-pdf-insp-btn"
            onClick={() => setZoom((z) => Math.max(0.55, Number((z - 0.15).toFixed(2))))}
            title="缩小"
          >
            <ZoomOut size={13} />
          </button>
          <button
            type="button"
            className="emde-pdf-zoom-readout"
            onClick={() => setZoom(1)}
            title="点击恢复适应宽度"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className="emde-pdf-insp-btn"
            onClick={() => setZoom((z) => Math.min(2.6, Number((z + 0.15).toFixed(2))))}
            title="放大"
          >
            <ZoomIn size={13} />
          </button>
          {onInsertPageLink && (
            <button
              type="button"
              className="emde-pdf-insp-btn"
              data-testid="pdf-insert-link-btn"
              onClick={handleInsertCurrentPageLink}
              title={`在文档光标处插入「${shortDocName} P.${currentPage}」页码链接`}
            >
              <Link2 size={13} />
              <span>插页链</span>
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Full-Document Search Panel */}
      {searchOpen && (
        <div className="emde-pdf-search-panel" data-testid="pdf-search-panel">
          <div className="emde-pdf-search-bar">
            <Search size={13} className="emde-pdf-search-ico" />
            <input
              ref={searchInputRef}
              type="text"
              className="emde-pdf-search-input"
              data-testid="pdf-search-input"
              placeholder="搜关键词（如 BDTR / TIM1 / Flash）…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepSearchHit(e.shiftKey ? -1 : 1);
                }
              }}
            />
            {searchQuery && (
              <span className="emde-pdf-search-meta">
                {searchProgress
                  ? `${searchProgress.scanned}/${searchProgress.total}`
                  : searchHits.length > 0
                    ? `${Math.max(1, activeHitIdx + 1)}/${searchHits.length}`
                    : "0"}
              </span>
            )}
            <button
              type="button"
              className="emde-pdf-insp-btn"
              disabled={searchHits.length === 0}
              onClick={() => stepSearchHit(-1)}
              title="上一处匹配"
            >
              <ChevronLeft size={12} />
            </button>
            <button
              type="button"
              className="emde-pdf-insp-btn"
              disabled={searchHits.length === 0}
              onClick={() => stepSearchHit(1)}
              title="下一处匹配"
            >
              <ChevronRight size={12} />
            </button>
            <button
              type="button"
              className="emde-pdf-insp-btn"
              onClick={() => {
                setSearchQuery("");
                setSearchOpen(false);
              }}
              title="关闭搜索"
            >
              <X size={12} />
            </button>
          </div>
          {searchQuery.trim() && searchHits.length > 0 && (
            <div className="emde-pdf-search-hits" data-testid="pdf-search-hits">
              {searchHits.slice(0, 40).map((hit, idx) => (
                <button
                  key={`hit-${hit.page}-${idx}`}
                  type="button"
                  className={`emde-pdf-hit-row${idx === activeHitIdx ? " is-active" : ""}`}
                  onClick={() => {
                    setActiveHitIdx(idx);
                    goToPage(hit.page);
                  }}
                >
                  <span className="emde-pdf-hit-page">P.{hit.page}</span>
                  <span className="emde-pdf-hit-snip">
                    {hit.snippet.slice(0, hit.matchStart)}
                    <mark className="emde-pdf-hit-mark">
                      {hit.snippet.slice(hit.matchStart, hit.matchEnd)}
                    </mark>
                    {hit.snippet.slice(hit.matchEnd)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Collapsible Outline / Bookmarks Drawer */}
      {outlineOpen && (
        <div className="emde-pdf-outline-panel" data-testid="pdf-outline-panel">
          {flatOutline.length === 0 ? (
            <div className="emde-pdf-outline-empty">
              {outlineLoaded ? "此 PDF 未包含内置书签目录，可使用搜索或页码跳转" : "正在读取目录…"}
            </div>
          ) : (
            <div className="emde-pdf-outline-list">
              {flatOutline.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`emde-pdf-outline-row${item.page === currentPage ? " is-active" : ""}`}
                  style={{ paddingLeft: `${10 + Math.min(4, item.depth) * 14}px` }}
                  disabled={item.page === null}
                  onClick={() => {
                    if (item.page !== null) {
                      goToPage(item.page);
                      setOutlineOpen(false);
                    }
                  }}
                >
                  <span className="emde-pdf-outline-title">{item.title}</span>
                  {item.page !== null && (
                    <span className="emde-pdf-outline-page">P.{item.page}</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main Scrollable Page Stage */}
      <div className="emde-pdf-stage-wrap">
        <div
          className={`emde-pdf-insp-stage${showDock ? " has-dock" : ""}`}
          ref={stageRef}
          onWheel={handleStageWheel}
        >
          {loading && <div className="emde-pdf-crop-status">正在打开 PDF 手册…</div>}
          {error && <div className="emde-pdf-crop-status is-error">加载失败：{error}</div>}
          <div
            className={`emde-pdf-page-shell${cropMode ? " is-cropping" : ""}`}
            data-pdf-invert={darkAdapt ? "auto" : "off"}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
          >
            <canvas ref={canvasRef} className="emde-pdf-full-canvas" />
            <div
              ref={textLayerRef}
              className={`emde-pdf-text-layer${cropMode ? " is-disabled" : ""}`}
              data-testid="pdf-text-layer"
            />
            {activeBox && (
              <>
                <div
                  className="emde-pdf-scrim"
                  style={{ left: 0, top: 0, width: "100%", height: `${activeBox[1] / 10}%` }}
                />
                <div
                  className="emde-pdf-scrim"
                  style={{
                    left: 0,
                    top: `${activeBox[3] / 10}%`,
                    width: "100%",
                    bottom: 0,
                  }}
                />
                <div
                  className="emde-pdf-scrim"
                  style={{
                    left: 0,
                    top: `${activeBox[1] / 10}%`,
                    width: `${activeBox[0] / 10}%`,
                    height: `${(activeBox[3] - activeBox[1]) / 10}%`,
                  }}
                />
                <div
                  className="emde-pdf-scrim"
                  style={{
                    left: `${activeBox[2] / 10}%`,
                    right: 0,
                    top: `${activeBox[1] / 10}%`,
                    height: `${(activeBox[3] - activeBox[1]) / 10}%`,
                  }}
                />
                <div
                  className="emde-pdf-rect-overlay"
                  data-testid="pdf-rect-overlay"
                  style={{
                    left: `${activeBox[0] / 10}%`,
                    top: `${activeBox[1] / 10}%`,
                    width: `${(activeBox[2] - activeBox[0]) / 10}%`,
                    height: `${(activeBox[3] - activeBox[1]) / 10}%`,
                  }}
                />
              </>
            )}
          </div>
        </div>

        {/* Floating Bottom Action Pill (only visible while cropping or with an active selection) */}
        {showDock && (
          <div className="emde-pdf-float-dock" data-testid="pdf-crop-dock">
            {draftRect ? (
              <>
                <span
                  className="emde-pdf-dock-label"
                  title={`rect=${draftRect.map((v) => Math.round(v)).join(",")}`}
                >
                  第 {currentPage} 页 · 切片
                </span>
                {onUpdateCrop && (
                  <button
                    type="button"
                    className="emde-pdf-dock-btn is-primary"
                    data-testid="pdf-apply-crop-btn"
                    onClick={() => {
                      onUpdateCrop(currentPage, draftRect);
                      setCropMode(false);
                    }}
                  >
                    更新切片
                  </button>
                )}
                {onInsertExcerpt && (
                  <button
                    type="button"
                    className={`emde-pdf-dock-btn${onUpdateCrop ? "" : " is-primary"}`}
                    data-testid="pdf-insert-crop-btn"
                    onClick={handleInsertSliceIntoDoc}
                    title="将当前框选切片插入到 Markdown 文档光标处"
                  >
                    <Plus size={12} />
                    <span>{onUpdateCrop ? "另插" : "插入文档"}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="emde-pdf-dock-btn"
                  onClick={handleCopyMarkdown}
                  title="复制 Markdown 切片引用"
                >
                  <Copy size={12} />
                  <span>{copied ? "已复制" : "复制"}</span>
                </button>
                <button
                  type="button"
                  className="emde-pdf-dock-icon"
                  onClick={() => {
                    setDraftRect(null);
                    setCropMode(false);
                    setDrag(null);
                  }}
                  title="清除选区"
                  aria-label="清除选区"
                >
                  <X size={13} />
                </button>
              </>
            ) : (
              <>
                <span className="emde-pdf-dock-label">在页面上拖拽框选切片区域</span>
                <button
                  type="button"
                  className="emde-pdf-dock-btn"
                  onClick={() => {
                    setCropMode(false);
                    setDrag(null);
                  }}
                >
                  取消
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
