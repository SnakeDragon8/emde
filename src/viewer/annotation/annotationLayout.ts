import type { AnnotationItem } from "@/types/emde";

export interface AnnPixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AnnLeaderLine {
  /** Normalized 0..1000 SVG coordinates from pill edge to shape anchor */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface ComputedAnnotationLabelLayout {
  itemId: string;
  kind: "pill" | "callout";
  /** Top-left pixel X for pills, center pixel X for callout pins */
  x: number;
  /** Top-left pixel Y for pills, center pixel Y for callout pins */
  y: number;
  rect: AnnPixelRect;
  leader?: AnnLeaderLine;
}

export interface AnnotationStageLayout {
  width: number;
  height: number;
  labels: Map<string, ComputedAnnotationLabelLayout>;
  shapes: Map<string, AnnPixelRect>;
}

const DEFAULT_STAGE_W = 760;
const DEFAULT_STAGE_H = 420;
const PILL_H = 24;
const CALLOUT_SIZE = 24;
const EDGE_MARGIN = 4;

export function estimateAnnPillWidth(label: string): number {
  let px = 18; // horizontal padding + border + breathing room
  for (const ch of label) {
    const cp = ch.codePointAt(0) ?? 0;
    const isWide = cp > 0x2e7f || (cp >= 0x2460 && cp <= 0x24ff);
    px += isWide ? 12.6 : 7.3;
  }
  return Math.max(34, Math.ceil(px));
}

function clamp(v: number, lo: number, hi: number): number {
  if (hi < lo) return lo;
  return Math.max(lo, Math.min(hi, v));
}

export function expandRect(r: AnnPixelRect, pad: number): AnnPixelRect {
  return {
    x: r.x - pad,
    y: r.y - pad,
    w: r.w + pad * 2,
    h: r.h + pad * 2,
  };
}

export function rectOverlapArea(a: AnnPixelRect, b: AnnPixelRect): number {
  const xOverlap = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  if (xOverlap <= 0) return 0;
  const yOverlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (yOverlap <= 0) return 0;
  return xOverlap * yOverlap;
}

export function rectsOverlap(a: AnnPixelRect, b: AnnPixelRect): boolean {
  return rectOverlapArea(a, b) > 0;
}

function computeShapePixelRect(
  it: AnnotationItem,
  w: number,
  h: number
): AnnPixelRect | null {
  if ((it.type === "box" || it.type === "highlight") && it.rect) {
    const [x1, y1, x2, y2] = it.rect;
    const px1 = (x1 / 1000) * w;
    const py1 = (y1 / 1000) * h;
    const px2 = (x2 / 1000) * w;
    const py2 = (y2 / 1000) * h;
    return {
      x: Math.min(px1, px2),
      y: Math.min(py1, py2),
      w: Math.max(4, Math.abs(px2 - px1)),
      h: Math.max(4, Math.abs(py2 - py1)),
    };
  }
  if (it.type === "arrow" && it.from && it.to) {
    const x1 = (it.from[0] / 1000) * w;
    const y1 = (it.from[1] / 1000) * h;
    const x2 = (it.to[0] / 1000) * w;
    const y2 = (it.to[1] / 1000) * h;
    return {
      x: Math.min(x1, x2) - 4,
      y: Math.min(y1, y2) - 4,
      w: Math.max(8, Math.abs(x2 - x1) + 8),
      h: Math.max(8, Math.abs(y2 - y1) + 8),
    };
  }
  if (it.type === "callout" && it.point) {
    const cx = (it.point[0] / 1000) * w;
    const cy = (it.point[1] / 1000) * h;
    return {
      x: cx - CALLOUT_SIZE / 2,
      y: cy - CALLOUT_SIZE / 2,
      w: CALLOUT_SIZE,
      h: CALLOUT_SIZE,
    };
  }
  return null;
}

interface LabelCandidate {
  x: number;
  y: number;
  baseCost: number;
  anchorPx?: { x: number; y: number };
  pillAttachSide?: "bottom" | "top";
}

/**
 * Computes static collision-avoiding positions for all annotation label pills and callout pins.
 * Preserves the default top-left placement whenever unobstructed, and automatically shifts
 * colliding adjacent labels (e.g. below the box, right-aligned, or stepped upward with a thin leader)
 * so dense schematics stay legible even before selection.
 */
export function computeAnnotationLayouts(
  items: readonly AnnotationItem[],
  stageW: number,
  stageH: number
): AnnotationStageLayout {
  const w = Number.isFinite(stageW) && stageW > 20 ? stageW : DEFAULT_STAGE_W;
  const h = Number.isFinite(stageH) && stageH > 20 ? stageH : DEFAULT_STAGE_H;

  const shapes = new Map<string, AnnPixelRect>();
  for (const it of items) {
    const r = computeShapePixelRect(it, w, h);
    if (r) shapes.set(it.id, r);
  }

  const labels = new Map<string, ComputedAnnotationLabelLayout>();
  const placedRects: AnnPixelRect[] = [];

  // 1. Place fixed callout pins first so text pills avoid colliding with them
  for (const it of items) {
    if (it.type === "callout" && it.point) {
      const cx = (it.point[0] / 1000) * w;
      const cy = (it.point[1] / 1000) * h;
      const rect: AnnPixelRect = {
        x: cx - CALLOUT_SIZE / 2,
        y: cy - CALLOUT_SIZE / 2,
        w: CALLOUT_SIZE,
        h: CALLOUT_SIZE,
      };
      labels.set(it.id, { itemId: it.id, kind: "callout", x: cx, y: cy, rect });
      placedRects.push(rect);
    }
  }

  // 2. Greedily place box/highlight/arrow label pills with collision avoidance
  for (const it of items) {
    if (it.type === "callout" || !it.label) continue;
    const pillW = Math.min(w - EDGE_MARGIN * 2, estimateAnnPillWidth(it.label));
    const clampX = (rawX: number) => clamp(rawX, EDGE_MARGIN, w - pillW - EDGE_MARGIN);
    const candidates: LabelCandidate[] = [];

    if ((it.type === "box" || it.type === "highlight") && it.rect) {
      const shape = shapes.get(it.id)!;
      const bx1 = shape.x;
      const by1 = shape.y;
      const bx2 = shape.x + shape.w;
      const by2 = shape.y + shape.h;
      const anchorTopX = (px: number) => clamp(px + pillW / 2, bx1 + 4, bx2 - 4);

      // Default: top-left directly above the box
      candidates.push({ x: clampX(bx1), y: by1 - PILL_H - 4, baseCost: 0 });
      // Alt 1: top-right aligned above the box (keeps wider boxes' labels in upper whitespace without covering rows below)
      candidates.push({ x: clampX(bx2 - pillW), y: by1 - PILL_H - 4, baseCost: 8 });
      // Alt 2: bottom-left directly below the box (separates narrow vertical boxes cleanly into lower whitespace)
      candidates.push({ x: clampX(bx1), y: by2 + 4, baseCost: 12 });
      // Alt 3: bottom-right aligned below the box
      candidates.push({ x: clampX(bx2 - pillW), y: by2 + 4, baseCost: 18 });
      // Alt 4: stacked upward 1-2 rows with thin leader line
      for (let step = 1; step <= 2; step++) {
        const cx = clampX(bx1);
        candidates.push({
          x: cx,
          y: by1 - PILL_H - 4 - step * (PILL_H + 6),
          baseCost: 22 + step * 14,
          anchorPx: { x: anchorTopX(cx), y: by1 },
          pillAttachSide: "bottom",
        });
      }
      // Alt 5: stacked downward 1-2 rows with thin leader line
      for (let step = 1; step <= 2; step++) {
        const cx = clampX(bx1);
        candidates.push({
          x: cx,
          y: by2 + 4 + step * (PILL_H + 6),
          baseCost: 28 + step * 14,
          anchorPx: { x: anchorTopX(cx), y: by2 },
          pillAttachSide: "top",
        });
      }
      // Alt 6: inside top-left fallback when the box touches the top edge of the image
      candidates.push({ x: clampX(bx1), y: by1 + 4, baseCost: 34 });
    } else if (it.type === "arrow" && it.from && it.to) {
      const x1 = (it.from[0] / 1000) * w;
      const y1 = (it.from[1] / 1000) * h;
      const x2 = (it.to[0] / 1000) * w;
      const y2 = (it.to[1] / 1000) * h;
      const mx = (x1 + x2) / 2;
      const topY = Math.min(y1, y2);
      const botY = Math.max(y1, y2);
      candidates.push({ x: clampX(mx - pillW / 2), y: topY - PILL_H - 4, baseCost: 0 });
      candidates.push({ x: clampX(mx - pillW / 2), y: botY + 4, baseCost: 12 });
      candidates.push({
        x: clampX(mx - pillW / 2),
        y: topY - PILL_H - 4 - (PILL_H + 6),
        baseCost: 26,
        anchorPx: { x: mx, y: topY },
        pillAttachSide: "bottom",
      });
    } else {
      continue;
    }

    let best = candidates[0];
    let bestScore = Number.POSITIVE_INFINITY;

    for (const cand of candidates) {
      const rect: AnnPixelRect = { x: cand.x, y: cand.y, w: pillW, h: PILL_H };
      const expanded = expandRect(rect, 3);
      let score = cand.baseCost;

      if (rect.y < EDGE_MARGIN || rect.y + rect.h > h - EDGE_MARGIN) {
        score += 10000;
      }

      for (const other of placedRects) {
        const area = rectOverlapArea(expanded, other);
        if (area > 0) {
          score += 5000 + area * 3;
        }
      }

      for (const [shapeId, shapeRect] of shapes.entries()) {
        const area = rectOverlapArea(rect, shapeRect);
        if (area > 0) {
          // Prefer empty margin over covering neighbor schematic components or own box interior
          score += shapeId === it.id ? Math.min(140, area * 0.2) : Math.min(200, area * 0.25);
        }
      }

      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
    }

    const finalY = clamp(best.y, EDGE_MARGIN, h - PILL_H - EDGE_MARGIN);
    const finalRect: AnnPixelRect = { x: best.x, y: finalY, w: pillW, h: PILL_H };
    let leader: AnnLeaderLine | undefined;

    if (best.anchorPx && best.pillAttachSide) {
      const pillEdgeY = best.pillAttachSide === "bottom" ? finalY + PILL_H : finalY;
      const distY = Math.abs(pillEdgeY - best.anchorPx.y);
      if (distY > 6) {
        leader = {
          x1: (best.anchorPx.x / w) * 1000,
          y1: (pillEdgeY / h) * 1000,
          x2: (best.anchorPx.x / w) * 1000,
          y2: (best.anchorPx.y / h) * 1000,
        };
      }
    }

    labels.set(it.id, {
      itemId: it.id,
      kind: "pill",
      x: best.x,
      y: finalY,
      rect: finalRect,
      leader,
    });
    placedRects.push(finalRect);
  }

  return { width: w, height: h, labels, shapes };
}

/**
 * Returns IDs of other annotations whose label pills/pins spatially collide with either
 * the focused item's label pill OR the focused item's schematic region, so they fade out
 * cleanly while the user inspects the focused item.
 */
export function findCollidingAnnotationIds(
  focusId: string | null,
  layout: AnnotationStageLayout,
  labelPad = 6
): Set<string> {
  const hidden = new Set<string>();
  if (!focusId) return hidden;

  const focusLabel = layout.labels.get(focusId);
  const focusShape = layout.shapes.get(focusId);
  const focusLabelBox = focusLabel ? expandRect(focusLabel.rect, labelPad) : null;
  const focusShapeBox = focusShape ? expandRect(focusShape, 2) : null;

  for (const [otherId, otherLabel] of layout.labels.entries()) {
    if (otherId === focusId) continue;
    const hitsLabel = focusLabelBox !== null && rectsOverlap(focusLabelBox, otherLabel.rect);
    const hitsShape = focusShapeBox !== null && rectsOverlap(focusShapeBox, otherLabel.rect);
    if (hitsLabel || hitsShape) {
      hidden.add(otherId);
    }
  }

  return hidden;
}
