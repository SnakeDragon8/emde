import React, { useCallback, useEffect, useRef, useState } from "react";
import { Moon, RotateCcw, Sun, X, ZoomIn, ZoomOut } from "lucide-react";
import type { ThemeMode } from "@/types/emde";
import { registerBlockingOverlay } from "@/utils/overlayBus";
import {
  getMediaDarkOverride,
  isSvgAssetUrl,
  resolveImageDarkMode,
  setMediaDarkOverride,
  subscribeMediaDarkAdapt,
  type MediaDarkOverride,
} from "@/utils/darkMediaAdapt";

export interface LightboxImage {
  src: string;
  alt?: string;
  rawSrc?: string;
  adaptKey?: string;
}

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

export const ImageLightbox: React.FC<ImageLightboxProps> = ({ image, theme = "light", onClose }) => {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [vectorFitWidth, setVectorFitWidth] = useState<number | null>(null);
  const [localOverride, setLocalOverride] = useState<MediaDarkOverride | undefined>(undefined);
  const [, setSyncTick] = useState(0);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const scaleRef = useRef(1);
  const offsetRef = useRef({ x: 0, y: 0 });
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

  scaleRef.current = scale;
  offsetRef.current = offset;

  const resetView = useCallback(() => {
    setScale(1);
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
    } else if (nextScale <= 1) {
      setOffset({ x: 0, y: 0 });
    }
    setScale(nextScale);
  }, []);

  useEffect(() => {
    if (!image) return;
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setDragging(false);
    setVectorFitWidth(null);
    setLocalOverride(undefined);
    dragRef.current = null;

    const release = registerBlockingOverlay("image-lightbox");
    const unsub = image.adaptKey
      ? subscribeMediaDarkAdapt((key) => {
          if (key === image.adaptKey) setSyncTick((t) => t + 1);
        })
      : null;

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      } else if (e.key === "+" || e.key === "=") {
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
    };
  }, [image, onClose, resetView, zoomAtPoint]);

  if (!image) return null;

  const rawOrSrc = image.rawSrc || image.src;
  const isSvg = isSvgAssetUrl(rawOrSrc, image.src);
  const currentOverride = image.adaptKey ? getMediaDarkOverride(image.adaptKey) : localOverride;
  const effectiveMode = resolveImageDarkMode(rawOrSrc, image.src, currentOverride);
  const isInverted = theme === "dark" && effectiveMode === "invert";

  const toggleDarkAdapt = () => {
    const next: MediaDarkOverride = effectiveMode === "invert" ? "original" : "invert";
    if (image.adaptKey) {
      setMediaDarkOverride(image.adaptKey, next);
    } else {
      setLocalOverride(next);
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const imgRect = imgRef.current?.getBoundingClientRect();
    const onImage = Boolean(
      imgRect &&
        e.clientX >= imgRect.left &&
        e.clientX <= imgRect.right &&
        e.clientY >= imgRect.top &&
        e.clientY <= imgRect.bottom
    );
    // Allow dragging anywhere when zoomed in, or directly on the image at any scale
    if (!onImage && scaleRef.current <= 1.01) return;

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
    const imgRect = imgRef.current?.getBoundingClientRect();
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
    if (scaleRef.current > 1.05) {
      resetView();
    } else {
      zoomAtPoint(2.2, e.clientX, e.clientY);
    }
  };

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
          title="重置 100% (0)"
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
        {theme === "dark" && (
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
        className={`emde-lightbox-stage${dragging ? " is-dragging" : ""}${scale > 1.01 ? " is-zoomed" : ""}`}
        data-testid="lightbox-stage"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onClick={handleStageClick}
        onDoubleClick={handleStageDoubleClick}
      >
        <img
          ref={imgRef}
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
      </div>

      {image.alt && <div className="emde-lightbox-caption">{image.alt}</div>}
    </div>
  );
};
