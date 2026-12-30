import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy, Moon, RotateCcw, Sun, X, ZoomIn, ZoomOut } from "lucide-react";
import type { ThemeMode } from "@/types/emde";
import { parseSvgElementSafe } from "@/codeblock/mermaidPreview";
import { asciiDiagramSpanClass, scanAsciiDiagramLineSpans } from "@/utils/asciiDiagram";
import { writeClipboardSafe } from "@/utils/copyFeedback";
import { registerBlockingOverlay } from "@/utils/overlayBus";
import {
  getMediaDarkOverride,
  isSvgAssetUrl,
  resolveImageDarkMode,
  setMediaDarkOverride,
  subscribeMediaDarkAdapt,
  type MediaDarkOverride,
} from "@/utils/darkMediaAdapt";
import { isNativeDarkVariantActive } from "@/utils/themeImageVariants";

export interface LightboxSvgDiagram {
  svg: string;
  width: number;
  height: number;
  title?: string;
  sourceCode?: string;
}

export interface LightboxImage {
  src: string;
  alt?: string;
  rawSrc?: string;
  adaptKey?: string;
  asciiDiagram?: {
    code: string;
    title?: string;
  };
  svgDiagram?: LightboxSvgDiagram;
}

export type OpenLightboxFn = (
  src: string,
  alt: string,
  rawSrc?: string,
  adaptKey?: string,
  asciiDiagram?: { code: string; title?: string },
  svgDiagram?: LightboxSvgDiagram
) => void;

interface ImageLightboxProps {
  image: LightboxImage | null;
  theme?: ThemeMode;
  onClose: () => void;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 8;

function clampScale(s: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, +s.toFixed(3)));
}

function renderAsciiDiagramContent(code: string): React.ReactNode {
  const lines = code.split(/\r?\n/);
  return lines.map((line, lineIdx) => {
    const spans = scanAsciiDiagramLineSpans(line);
    const parts: React.ReactNode[] = [];
    let cur = 0;
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i];
      if (sp.from > cur) {
        parts.push(line.slice(cur, sp.from));
      }
      parts.push(
        <span key={i} className={asciiDiagramSpanClass(sp.kind)}>
          {line.slice(sp.from, sp.to)}
        </span>
      );
      cur = sp.to;
    }
    if (cur < line.length) {
      parts.push(line.slice(cur));
    }
    if (lineIdx < lines.length - 1) {
      parts.push("\n");
    }
    return <React.Fragment key={lineIdx}>{parts}</React.Fragment>;
  });
}

export const ImageLightbox: React.FC<ImageLightboxProps> = ({ image, theme = "light", onClose }) => {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [vectorFitWidth, setVectorFitWidth] = useState<number | null>(null);
  const [localOverride, setLocalOverride] = useState<MediaDarkOverride | undefined>(undefined);
  const [copiedAscii, setCopiedAscii] = useState(false);
  const [, setSyncTick] = useState(0);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLElement | null>(null);
  const svgHostRef = useRef<HTMLDivElement | null>(null);
  const initialScaleRef = useRef(1);
  const scaleRef = useRef(1);
  const offsetRef = useRef({ x: 0, y: 0 });
  const copyTimerRef = useRef<number>(0);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
    startedOnImage: boolean;
  } | null>(null);
  const suppressBackdropClickRef = useRef(false);

  useLayoutEffect(() => {
    scaleRef.current = scale;
    offsetRef.current = offset;
  }, [scale, offset]);

  const resetView = useCallback(() => {
    setScale(initialScaleRef.current);
    setOffset({ x: 0, y: 0 });
  }, []);

  const zoomAtPoint = useCallback((nextScaleRaw: number, clientX?: number, clientY?: number) => {
    const prevScale = scaleRef.current;
    const nextScale = clampScale(nextScaleRaw);
    if (nextScale === prevScale) return;

    const stage = stageRef.current;
    if (stage && clientX !== undefined && clientY !== undefined) {
      const rect = stage.getBoundingClientRect();
      const px = clientX - (rect.left + rect.width / 2);
      const py = clientY - (rect.top + rect.height / 2);
      const ratio = nextScale / prevScale;
      const prev = offsetRef.current;
      setOffset({
        x: px - (px - prev.x) * ratio,
        y: py - (py - prev.y) * ratio,
      });
    } else if (nextScale <= initialScaleRef.current) {
      setOffset({ x: 0, y: 0 });
    }
    setScale(nextScale);
  }, []);

  useEffect(() => {
    if (!image) return;
    initialScaleRef.current = 1;
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setDragging(false);
    setVectorFitWidth(null);
    setLocalOverride(undefined);
    setCopiedAscii(false);
    dragRef.current = null;

    const release = registerBlockingOverlay("image-lightbox", { onEscape: onClose });
    const unsub = image.adaptKey
      ? subscribeMediaDarkAdapt((key) => {
          if (key === image.adaptKey) setSyncTick((t) => t + 1);
        })
      : null;

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "+" || e.key === "=") {
        zoomAtPoint(scaleRef.current * 1.25);
      } else if (e.key === "-") {
        zoomAtPoint(scaleRef.current / 1.25);
      } else if (e.key === "0") {
        resetView();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        setOffset((o) => ({ x: o.x + 80, y: o.y }));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setOffset((o) => ({ x: o.x - 80, y: o.y }));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setOffset((o) => ({ x: o.x, y: o.y + 80 }));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setOffset((o) => ({ x: o.x, y: o.y - 80 }));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      unsub?.();
      release();
      window.removeEventListener("keydown", onKey);
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = 0;
      }
    };
  }, [image, onClose, resetView, zoomAtPoint]);

  useLayoutEffect(() => {
    if (image?.asciiDiagram) {
      const el = contentRef.current;
      if (!el) return;
      const natW = el.scrollWidth;
      const natH = el.scrollHeight;
      if (natW > 0 && natH > 0) {
        const maxW = window.innerWidth * 0.88;
        const maxH = window.innerHeight * 0.8;
        const fit = clampScale(Math.min(1.15, maxW / natW, maxH / natH));
        initialScaleRef.current = fit;
        setScale(fit);
        setOffset({ x: 0, y: 0 });
      }
      return;
    }

    if (image?.svgDiagram) {
      const host = svgHostRef.current;
      if (!host) return;
      host.textContent = "";
      const svgEl = parseSvgElementSafe(image.svgDiagram.svg);
      const natW = Math.max(1, image.svgDiagram.width);
      const natH = Math.max(1, image.svgDiagram.height);
      if (svgEl) {
        svgEl.setAttribute("width", String(Math.round(natW)));
        svgEl.setAttribute("height", String(Math.round(natH)));
        host.appendChild(svgEl);
      }
      const maxW = Math.max(240, window.innerWidth * 0.88 - 56);
      const maxH = Math.max(200, window.innerHeight * 0.8 - 56);
      const fit = clampScale(Math.min(1.6, maxW / natW, maxH / natH));
      initialScaleRef.current = fit;
      setScale(fit);
      setOffset({ x: 0, y: 0 });
    }
  }, [image]);

  if (!image) return null;

  const isAscii = Boolean(image.asciiDiagram);
  const isSvgDiagram = Boolean(image.svgDiagram);
  const rawOrSrc = image.rawSrc || image.src;
  const isSvg = !isAscii && !isSvgDiagram && isSvgAssetUrl(rawOrSrc, image.src);
  const currentOverride = image.adaptKey ? getMediaDarkOverride(image.adaptKey) : localOverride;
  const hasNativeDark = isNativeDarkVariantActive(image.adaptKey);
  const effectiveMode = resolveImageDarkMode(rawOrSrc, image.src, currentOverride, hasNativeDark);
  const isInverted = !isAscii && !isSvgDiagram && theme === "dark" && effectiveMode === "invert";

  const toggleDarkAdapt = () => {
    const next: MediaDarkOverride = effectiveMode === "invert" ? "original" : "invert";
    if (image.adaptKey) {
      setMediaDarkOverride(image.adaptKey, next);
    } else {
      setLocalOverride(next);
    }
  };

  const copyableDiagramSource = image.asciiDiagram?.code ?? image.svgDiagram?.sourceCode;

  const handleCopyAscii = () => {
    if (!copyableDiagramSource) return;
    writeClipboardSafe(copyableDiagramSource);
    setCopiedAscii(true);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = 0;
      setCopiedAscii(false);
    }, 1000);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const imgRect = contentRef.current?.getBoundingClientRect();
    const onImage = Boolean(
      imgRect &&
        e.clientX >= imgRect.left &&
        e.clientX <= imgRect.right &&
        e.clientY >= imgRect.top &&
        e.clientY <= imgRect.bottom
    );
    // Allow dragging anywhere when zoomed in, or directly on the content at any scale
    if (!onImage && scaleRef.current <= initialScaleRef.current + 0.01) return;

    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: offsetRef.current.x,
      origY: offsetRef.current.y,
      moved: false,
      startedOnImage: onImage,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) >= 4) {
      d.moved = true;
    }
    if (d.moved) {
      setOffset({ x: d.origX + dx, y: d.origY + dy });
    }
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (d.moved || d.startedOnImage) {
      suppressBackdropClickRef.current = true;
      window.setTimeout(() => {
        suppressBackdropClickRef.current = false;
      }, 0);
    }
    dragRef.current = null;
    setDragging(false);
  };

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressBackdropClickRef.current) return;
    const imgRect = contentRef.current?.getBoundingClientRect();
    const onImage = Boolean(
      imgRect &&
        e.clientX >= imgRect.left &&
        e.clientX <= imgRect.right &&
        e.clientY >= imgRect.top &&
        e.clientY <= imgRect.bottom
    );
    if (!onImage) onClose();
  };

  const handleStageDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (scaleRef.current > initialScaleRef.current * 1.05) {
      resetView();
    } else {
      zoomAtPoint(Math.max(1.35, initialScaleRef.current * 2.2), e.clientX, e.clientY);
    }
  };

  const caption = image.asciiDiagram?.title || image.svgDiagram?.title || image.alt;

  return (
    <div
      className="emde-lightbox-backdrop"
      data-testid="image-lightbox"
      onWheel={(e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        zoomAtPoint(scaleRef.current * factor, e.clientX, e.clientY);
      }}
    >
      <div className="emde-lightbox-toolbar" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="emde-lightbox-btn"
          onClick={() => zoomAtPoint(scaleRef.current / 1.25)}
          title="缩小 (-)"
          aria-label="缩小"
        >
          <ZoomOut size={14} />
        </button>
        <button
          type="button"
          className="emde-lightbox-btn"
          onClick={resetView}
          title="复原适配视图 (0)"
          aria-label="重置缩放"
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          type="button"
          className="emde-lightbox-btn"
          onClick={() => zoomAtPoint(scaleRef.current * 1.25)}
          title="放大 (+)"
          aria-label="放大"
        >
          <ZoomIn size={14} />
        </button>
        <button
          type="button"
          className="emde-lightbox-btn"
          onClick={resetView}
          title="复原视图 (0)"
          aria-label="复原"
        >
          <RotateCcw size={13} />
        </button>
        {copyableDiagramSource && (
          <button
            type="button"
            className="emde-lightbox-btn"
            data-testid="lightbox-copy-ascii-btn"
            onClick={handleCopyAscii}
            title={isSvgDiagram ? "复制图表源码" : "复制字符图源码"}
            aria-label={isSvgDiagram ? "复制图表源码" : "复制字符图"}
          >
            {copiedAscii ? <Check size={14} /> : <Copy size={14} />}
          </button>
        )}
        {!isAscii && !isSvgDiagram && theme === "dark" && (
          <button
            type="button"
            className="emde-lightbox-btn"
            data-testid="lightbox-dark-adapt-btn"
            onClick={toggleDarkAdapt}
            title={isInverted ? "显示原色" : "暗色适配"}
            aria-label={isInverted ? "显示原色" : "暗色适配"}
          >
            {isInverted ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        )}
        <button
          type="button"
          className="emde-lightbox-btn"
          onClick={onClose}
          title="关闭 (Esc)"
          aria-label="关闭预览"
        >
          <X size={15} />
        </button>
      </div>

      <div
        ref={stageRef}
        className={`emde-lightbox-stage${dragging ? " is-dragging" : ""}${scale > initialScaleRef.current + 0.01 ? " is-zoomed" : ""}`}
        data-testid="lightbox-stage"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onClick={handleStageClick}
        onDoubleClick={handleStageDoubleClick}
      >
        {image.asciiDiagram ? (
          <pre
            ref={(el) => {
              contentRef.current = el;
            }}
            className="emde-lightbox-ascii"
            data-testid="lightbox-ascii-diagram"
            data-scale={String(scale)}
            data-offset-x={String(Math.round(offset.x))}
            data-offset-y={String(Math.round(offset.y))}
            style={{
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
            }}
          >
            {renderAsciiDiagramContent(image.asciiDiagram.code)}
          </pre>
        ) : image.svgDiagram ? (
          <div
            ref={(el) => {
              contentRef.current = el;
              svgHostRef.current = el;
            }}
            className="emde-lightbox-svg"
            data-testid="lightbox-svg-diagram"
            data-scale={String(scale)}
            data-offset-x={String(Math.round(offset.x))}
            data-offset-y={String(Math.round(offset.y))}
            style={{
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
            }}
          />
        ) : (
          <img
            ref={(el) => {
              contentRef.current = el;
            }}
            src={image.src}
            alt={image.alt || ""}
            draggable={false}
            data-dark-adapt={isInverted ? "invert" : "original"}
            data-scale={String(scale)}
            data-offset-x={String(Math.round(offset.x))}
            data-offset-y={String(Math.round(offset.y))}
            onLoad={(e) => {
              if (!isSvg) return;
              const el = e.currentTarget;
              const natW = el.naturalWidth;
              const natH = el.naturalHeight;
              if (natW > 0 && natH > 0) {
                const maxW = Math.min(window.innerWidth * 0.86, 1320);
                const maxH = window.innerHeight * 0.82;
                const fitW = Math.min(maxW, maxH * (natW / natH));
                const cappedW = Math.max(natW, Math.min(fitW, natW * 3));
                setVectorFitWidth(Math.round(cappedW));
              }
            }}
            style={{
              width: vectorFitWidth ? `${vectorFitWidth}px` : undefined,
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
            }}
          />
        )}
      </div>

      {caption && <div className="emde-lightbox-caption">{caption}</div>}
    </div>
  );
};
