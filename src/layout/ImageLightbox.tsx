import React, { useEffect, useState } from "react";
import { RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { registerBlockingOverlay } from "@/utils/overlayBus";

export interface LightboxImage {
  src: string;
  alt?: string;
}

interface ImageLightboxProps {
  image: LightboxImage | null;
  onClose: () => void;
}

export const ImageLightbox: React.FC<ImageLightboxProps> = ({ image, onClose }) => {
  const [scale, setScale] = useState(1);

  useEffect(() => {
    if (!image) return;
    setScale(1);
    const release = registerBlockingOverlay("image-lightbox");
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "+" || e.key === "=") setScale((s) => Math.min(4, +(s + 0.25).toFixed(2)));
      else if (e.key === "-") setScale((s) => Math.max(0.4, +(s - 0.25).toFixed(2)));
      else if (e.key === "0") setScale(1);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      release();
      window.removeEventListener("keydown", onKey);
    };
  }, [image, onClose]);

  if (!image) return null;

  return (
    <div
      className="emde-lightbox-backdrop"
      data-testid="image-lightbox"
      onClick={onClose}
      onWheel={(e) => {
        e.preventDefault();
        setScale((s) => {
          const next = e.deltaY < 0 ? s + 0.15 : s - 0.15;
          return Math.max(0.4, Math.min(4, +next.toFixed(2)));
        });
      }}
    >
      <div className="emde-lightbox-toolbar" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="emde-lightbox-btn"
          onClick={() => setScale((s) => Math.max(0.4, +(s - 0.25).toFixed(2)))}
          title="缩小 (-)"
          aria-label="缩小"
        >
          <ZoomOut size={14} />
        </button>
        <button
          type="button"
          className="emde-lightbox-btn"
          onClick={() => setScale(1)}
          title="重置 1:1 (0)"
          aria-label="重置缩放"
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          type="button"
          className="emde-lightbox-btn"
          onClick={() => setScale((s) => Math.min(4, +(s + 0.25).toFixed(2)))}
          title="放大 (+)"
          aria-label="放大"
        >
          <ZoomIn size={14} />
        </button>
        <button
          type="button"
          className="emde-lightbox-btn"
          onClick={() => setScale(1)}
          title="复原"
          aria-label="复原"
        >
          <RotateCcw size={13} />
        </button>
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

      <div className="emde-lightbox-stage" onClick={(e) => e.stopPropagation()}>
        <img
          src={image.src}
          alt={image.alt || ""}
          style={{ transform: `scale(${scale})` }}
        />
      </div>

      {image.alt && <div className="emde-lightbox-caption">{image.alt}</div>}
    </div>
  );
};
