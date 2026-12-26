import type { AnnotationDocument, AnnotationItem } from "@/types/emde";

export const ANNOTATION_COLOR_PRESETS = [
  "#e5484d",
  "#2563eb",
  "#059669",
  "#d97706",
  "#7c3aed",
  "#0891b2",
] as const;

export function clampAnnCoord(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.round(Math.max(0, Math.min(1000, v)) * 10) / 10;
}

export function nextAnnotationId(items: readonly AnnotationItem[]): string {
  let max = 0;
  for (const it of items) {
    const m = /^a(\d+)$/.exec(it.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `a${max + 1}`;
}

export function nextCalloutNumber(items: readonly AnnotationItem[]): number {
  let max = 0;
  for (const it of items) {
    if (it.type === "callout" && typeof it.number === "number") {
      max = Math.max(max, it.number);
    }
  }
  return max + 1;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawLabelPill(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  color: string,
  scale: number,
  maxW: number
) {
  if (!text.trim()) return;
  const fontSize = Math.round(13 * scale);
  ctx.font = `600 ${fontSize}px "Segoe UI", "Noto Sans SC", "Microsoft YaHei", sans-serif`;
  const padX = 7 * scale;
  const padY = 3 * scale;
  const metrics = ctx.measureText(text);
  const pillW = Math.min(maxW - 8, metrics.width + padX * 2);
  const pillH = fontSize + padY * 2;
  const px = Math.max(4, Math.min(maxW - pillW - 4, x));
  const py = Math.max(4, y - pillH - 4 * scale);

  ctx.save();
  ctx.fillStyle = color;
  drawRoundedRect(ctx, px, py, pillW, pillH, 4 * scale);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.textBaseline = "middle";
  ctx.fillText(text, px + padX, py + pillH / 2, pillW - padX * 2);
  ctx.restore();
}

const MAX_DECODED_BASE_IMAGES = 8;
const decodedBaseImgCache = new Map<string, HTMLImageElement>();

async function loadCachedBaseImage(baseImageUrl: string): Promise<HTMLImageElement | null> {
  const cached = decodedBaseImgCache.get(baseImageUrl);
  if (cached && cached.complete && cached.naturalWidth > 0) {
    decodedBaseImgCache.delete(baseImageUrl);
    decodedBaseImgCache.set(baseImageUrl, cached);
    return cached;
  }
  const img = await new Promise<HTMLImageElement | null>((resolve) => {
    const el = new Image();
    el.crossOrigin = "anonymous";
    el.onload = () => resolve(el);
    el.onerror = () => resolve(null);
    el.src = baseImageUrl;
  });
  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
    decodedBaseImgCache.set(baseImageUrl, img);
    if (decodedBaseImgCache.size > MAX_DECODED_BASE_IMAGES) {
      const oldest = decodedBaseImgCache.keys().next().value;
      if (oldest !== undefined) decodedBaseImgCache.delete(oldest);
    }
    return img;
  }
  return null;
}

async function encodeCanvasPngDataUrl(canvas: HTMLCanvasElement): Promise<string | null> {
  if (typeof canvas.toBlob === "function") {
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((b) => resolve(b), "image/png");
      } catch {
        resolve(null);
      }
    });
    if (blob) {
      return await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    }
  }
  try {
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

/**
 * Renders the immutable base image + normalized `0..1000` annotations onto an offscreen
 * HTML5 Canvas at physical resolution and asynchronously encodes PNG via `canvas.toBlob`
 * so 4K PNG compression stays off the UI main thread.
 */
export async function compositeAnnotatedPng(
  baseImageUrl: string,
  doc: AnnotationDocument
): Promise<string | null> {
  if (typeof document === "undefined" || !baseImageUrl) return null;

  const img = await loadCachedBaseImage(baseImageUrl);
  if (!img || img.naturalWidth === 0 || img.naturalHeight === 0) return null;

  const w = Math.min(4096, img.naturalWidth);
  const h = Math.min(4096, Math.round((img.naturalHeight * w) / img.naturalWidth));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.drawImage(img, 0, 0, w, h);

  const scale = Math.max(0.85, Math.min(2.5, w / 960));
  const toX = (nx: number) => (nx / 1000) * w;
  const toY = (ny: number) => (ny / 1000) * h;

  for (let i = 0; i < doc.annotations.length; i++) {
    const it = doc.annotations[i];
    const color = it.color || "#e5484d";

    if (it.type === "box" && it.rect) {
      const [x1, y1, x2, y2] = it.rect;
      const rx = toX(x1);
      const ry = toY(y1);
      const rw = Math.max(4, toX(x2) - rx);
      const rh = Math.max(4, toY(y2) - ry);

      ctx.save();
      ctx.fillStyle = `${color}1c`;
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(2, 2.5 * scale);
      drawRoundedRect(ctx, rx, ry, rw, rh, 5 * scale);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      drawLabelPill(ctx, it.label, rx, ry, color, scale, w);
    } else if (it.type === "highlight" && it.rect) {
      const [x1, y1, x2, y2] = it.rect;
      const rx = toX(x1);
      const ry = toY(y1);
      const rw = Math.max(4, toX(x2) - rx);
      const rh = Math.max(4, toY(y2) - ry);

      ctx.save();
      ctx.fillStyle = `${color}3d`;
      ctx.strokeStyle = `${color}99`;
      ctx.lineWidth = Math.max(1.5, 1.5 * scale);
      drawRoundedRect(ctx, rx, ry, rw, rh, 4 * scale);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      drawLabelPill(ctx, it.label, rx, ry, color, scale, w);
    } else if (it.type === "arrow" && it.from && it.to) {
      const x1 = toX(it.from[0]);
      const y1 = toY(it.from[1]);
      const x2 = toX(it.to[0]);
      const y2 = toY(it.to[1]);
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = 12 * scale;

      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = Math.max(2, 2.5 * scale);
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      drawLabelPill(ctx, it.label, (x1 + x2) / 2, Math.min(y1, y2), color, scale, w);
    } else if (it.type === "callout" && it.point) {
      const cx = toX(it.point[0]);
      const cy = toY(it.point[1]);
      const radius = 12 * scale;
      const num = String(it.number ?? i + 1);

      ctx.save();
      ctx.fillStyle = color;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2 * scale;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = "#ffffff";
      ctx.font = `700 ${Math.round(12 * scale)}px "Segoe UI", sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(num, cx, cy);
      ctx.restore();

      drawLabelPill(ctx, it.label, cx + radius + 4 * scale, cy + 8 * scale, color, scale, w);
    }
  }

  return encodeCanvasPngDataUrl(canvas);
}
