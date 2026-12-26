import React, { useRef, useState } from "react";
import { Code2, Cpu } from "lucide-react";
import type { AnnotationDocument, AnnotationItem } from "@/types/emde";
import { clampAnnCoord } from "./annotationComposite";

export interface LayeredAnnotationCanvasProps {
  baseImageUrl: string;
  alt?: string;
  doc: AnnotationDocument;
  editable?: boolean;
  selectedItemId?: string | null;
  onSelectItem?: (id: string | null) => void;
  onChangeItems?: (next: AnnotationItem[], commit: boolean) => void;
  onOpenLinkSymbol?: (symbol: string) => void;
  onOpenLinkReg?: (reg: string) => void;
}

type DragMode =
  | { kind: "move-rect"; itemId: string; startX: number; startY: number; orig: [number, number, number, number] }
  | { kind: "resize-rect"; itemId: string; corner: "nw" | "ne" | "sw" | "se"; orig: [number, number, number, number] }
  | { kind: "move-arrow-end"; itemId: string; end: "from" | "to" }
  | { kind: "move-callout"; itemId: string };

export const LayeredAnnotationCanvas: React.FC<LayeredAnnotationCanvasProps> = ({
  baseImageUrl,
  alt,
  doc,
  editable = false,
  selectedItemId = null,
  onSelectItem,
  onChangeItems,
  onOpenLinkSymbol,
  onOpenLinkReg,
}) => {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragMode | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const clientToNorm = (clientX: number, clientY: number): [number, number] | null => {
    const el = stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return [
      clampAnnCoord(((clientX - rect.left) / rect.width) * 1000),
      clampAnnCoord(((clientY - rect.top) / rect.height) * 1000),
    ];
  };

  const applyDrag = (clientX: number, clientY: number, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || !onChangeItems) return;
    const pt = clientToNorm(clientX, clientY);
    if (!pt) return;
    const [nx, ny] = pt;

    const next = doc.annotations.map((it): AnnotationItem => {
      if (it.id !== drag.itemId) return it;
      if (drag.kind === "move-rect") {
        const dx = nx - drag.startX;
        const dy = ny - drag.startY;
        const [ox1, oy1, ox2, oy2] = drag.orig;
        const w = ox2 - ox1;
        const h = oy2 - oy1;
        const x1 = clampAnnCoord(Math.max(0, Math.min(1000 - w, ox1 + dx)));
        const y1 = clampAnnCoord(Math.max(0, Math.min(1000 - h, oy1 + dy)));
        return { ...it, rect: [x1, y1, clampAnnCoord(x1 + w), clampAnnCoord(y1 + h)] };
      }
      if (drag.kind === "resize-rect") {
        let [x1, y1, x2, y2] = drag.orig;
        if (drag.corner === "nw") {
          x1 = nx;
          y1 = ny;
        } else if (drag.corner === "ne") {
          x2 = nx;
          y1 = ny;
        } else if (drag.corner === "sw") {
          x1 = nx;
          y2 = ny;
        } else {
          x2 = nx;
          y2 = ny;
        }
        return {
          ...it,
          rect: [
            clampAnnCoord(Math.min(x1, x2)),
            clampAnnCoord(Math.min(y1, y2)),
            clampAnnCoord(Math.max(x1, x2)),
            clampAnnCoord(Math.max(y1, y2)),
          ],
        };
      }
      if (drag.kind === "move-arrow-end") {
        return drag.end === "from" ? { ...it, from: [nx, ny] } : { ...it, to: [nx, ny] };
      }
      if (drag.kind === "move-callout") {
        return { ...it, point: [nx, ny] };
      }
      return it;
    });
    onChangeItems(next, commit);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    e.preventDefault();
    applyDrag(e.clientX, e.clientY, false);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    e.preventDefault();
    applyDrag(e.clientX, e.clientY, true);
    dragRef.current = null;
  };

  const activeNoteItem =
    doc.annotations.find((a) => a.id === (selectedItemId || hoveredId)) ?? null;

  return (
    <div className="emde-ann-canvas-wrap" data-testid="emde-annotation-canvas">
      <div
        ref={stageRef}
        className="emde-ann-stage"
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onClick={(e) => {
          if (e.target === stageRef.current || (e.target as HTMLElement).tagName === "IMG") {
            onSelectItem?.(null);
          }
        }}
      >
        <img
          src={baseImageUrl}
          alt={alt || "标注底图"}
          className="emde-ann-base-img"
          draggable={false}
        />

        <svg
          className="emde-ann-svg"
          viewBox="0 0 1000 1000"
          preserveAspectRatio="none"
        >
          <defs>
            {doc.annotations.map((it) => (
              <marker
                key={`mk-${it.id}`}
                id={`ann-arrow-${it.id}`}
                markerWidth="8"
                markerHeight="8"
                refX="7"
                refY="4"
                orient="auto"
              >
                <path d="M0,0 L8,4 L0,8 Z" fill={it.color || "#e5484d"} />
              </marker>
            ))}
          </defs>

          {doc.annotations.map((it) => {
            const isSel = it.id === selectedItemId;
            const color = it.color || "#e5484d";

            if ((it.type === "box" || it.type === "highlight") && it.rect) {
              const [x1, y1, x2, y2] = it.rect;
              const w = Math.max(2, x2 - x1);
              const h = Math.max(2, y2 - y1);
              return (
                <g key={it.id}>
                  <rect
                    x={x1}
                    y={y1}
                    width={w}
                    height={h}
                    rx={6}
                    fill={it.type === "highlight" ? `${color}3d` : `${color}1c`}
                    stroke={color}
                    strokeWidth={isSel ? 4.5 : 3}
                    vectorEffect="non-scaling-stroke"
                    className={`emde-ann-shape${editable ? " is-editable" : ""}${isSel ? " is-selected" : ""}`}
                    onMouseEnter={() => setHoveredId(it.id)}
                    onMouseLeave={() => setHoveredId((prev) => (prev === it.id ? null : prev))}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      onSelectItem?.(it.id);
                      if (!editable) return;
                      const pt = clientToNorm(e.clientX, e.clientY);
                      if (!pt) return;
                      (e.currentTarget as Element).setPointerCapture(e.pointerId);
                      dragRef.current = {
                        kind: "move-rect",
                        itemId: it.id,
                        startX: pt[0],
                        startY: pt[1],
                        orig: [x1, y1, x2, y2],
                      };
                    }}
                  />
                  {editable &&
                    isSel &&
                    (
                      [
                        ["nw", x1, y1],
                        ["ne", x2, y1],
                        ["sw", x1, y2],
                        ["se", x2, y2],
                      ] as const
                    ).map(([corner, hx, hy]) => (
                      <circle
                        key={corner}
                        cx={hx}
                        cy={hy}
                        r={8}
                        fill="#ffffff"
                        stroke={color}
                        strokeWidth={2.5}
                        vectorEffect="non-scaling-stroke"
                        className="emde-ann-handle"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          (e.currentTarget as Element).setPointerCapture(e.pointerId);
                          dragRef.current = {
                            kind: "resize-rect",
                            itemId: it.id,
                            corner,
                            orig: [x1, y1, x2, y2],
                          };
                        }}
                      />
                    ))}
                </g>
              );
            }

            if (it.type === "arrow" && it.from && it.to) {
              return (
                <g key={it.id}>
                  <line
                    x1={it.from[0]}
                    y1={it.from[1]}
                    x2={it.to[0]}
                    y2={it.to[1]}
                    stroke={color}
                    strokeWidth={isSel ? 4.5 : 3}
                    vectorEffect="non-scaling-stroke"
                    markerEnd={`url(#ann-arrow-${it.id})`}
                    className={`emde-ann-shape${editable ? " is-editable" : ""}`}
                    onMouseEnter={() => setHoveredId(it.id)}
                    onMouseLeave={() => setHoveredId((prev) => (prev === it.id ? null : prev))}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectItem?.(it.id);
                    }}
                  />
                  {editable && isSel && (
                    <>
                      <circle
                        cx={it.from[0]}
                        cy={it.from[1]}
                        r={8}
                        fill="#ffffff"
                        stroke={color}
                        strokeWidth={2.5}
                        vectorEffect="non-scaling-stroke"
                        className="emde-ann-handle"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          (e.currentTarget as Element).setPointerCapture(e.pointerId);
                          dragRef.current = { kind: "move-arrow-end", itemId: it.id, end: "from" };
                        }}
                      />
                      <circle
                        cx={it.to[0]}
                        cy={it.to[1]}
                        r={8}
                        fill="#ffffff"
                        stroke={color}
                        strokeWidth={2.5}
                        vectorEffect="non-scaling-stroke"
                        className="emde-ann-handle"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          (e.currentTarget as Element).setPointerCapture(e.pointerId);
                          dragRef.current = { kind: "move-arrow-end", itemId: it.id, end: "to" };
                        }}
                      />
                    </>
                  )}
                </g>
              );
            }

            return null;
          })}
        </svg>

        {/* Crisp HTML labels & callout pins (never distorted by non-square image aspect ratio) */}
        <div className="emde-ann-html-overlay">
          {doc.annotations.map((it, idx) => {
            const color = it.color || "#e5484d";
            const isSel = it.id === selectedItemId;

            if (it.type === "callout" && it.point) {
              return (
                <button
                  key={it.id}
                  type="button"
                  className={`emde-ann-callout-pin${isSel ? " is-selected" : ""}`}
                  style={{
                    left: `${it.point[0] / 10}%`,
                    top: `${it.point[1] / 10}%`,
                    backgroundColor: color,
                  }}
                  onMouseEnter={() => setHoveredId(it.id)}
                  onMouseLeave={() => setHoveredId((prev) => (prev === it.id ? null : prev))}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    onSelectItem?.(it.id);
                    if (!editable) return;
                    (e.currentTarget as Element).setPointerCapture(e.pointerId);
                    dragRef.current = { kind: "move-callout", itemId: it.id };
                  }}
                >
                  <span>{it.number ?? idx + 1}</span>
                </button>
              );
            }

            if (!it.label) return null;
            let leftPct = 0;
            let topPct = 0;
            if ((it.type === "box" || it.type === "highlight") && it.rect) {
              leftPct = it.rect[0] / 10;
              topPct = Math.max(0, it.rect[1] / 10);
            } else if (it.type === "arrow" && it.from && it.to) {
              leftPct = (it.from[0] + it.to[0]) / 20;
              topPct = Math.min(it.from[1], it.to[1]) / 10;
            } else {
              return null;
            }

            const flipInsideTop = topPct < 7;
            const shiftRightEdge = leftPct > 76;
            const transform = `${shiftRightEdge ? "translateX(-100%) " : ""}${flipInsideTop ? "translateY(4px)" : "translateY(-100%)"}`;

            return (
              <button
                key={`lbl-${it.id}`}
                type="button"
                className={`emde-ann-label-pill${isSel ? " is-selected" : ""}`}
                style={{
                  left: `${leftPct}%`,
                  top: `${topPct}%`,
                  transform,
                  backgroundColor: color,
                }}
                onMouseEnter={() => setHoveredId(it.id)}
                onMouseLeave={() => setHoveredId((prev) => (prev === it.id ? null : prev))}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectItem?.(it.id);
                }}
              >
                {it.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Contextual footer note & symbol/SVD quick-jump strip */}
      {activeNoteItem && (activeNoteItem.label || activeNoteItem.note || activeNoteItem.links) && (
        <div className="emde-ann-note-bar" data-testid="emde-ann-note-bar">
          <div className="emde-ann-note-main">
            <span
              className="emde-hex-field-dot"
              style={{ backgroundColor: activeNoteItem.color || "#e5484d" }}
            />
            <span className="emde-ann-note-title">{activeNoteItem.label || activeNoteItem.id}</span>
            {activeNoteItem.note && (
              <span className="emde-ann-note-text">{activeNoteItem.note}</span>
            )}
          </div>
          {activeNoteItem.links && (
            <div className="emde-ann-link-chips">
              {activeNoteItem.links.symbol && (
                <button
                  type="button"
                  className="emde-hexdiff-btn"
                  onClick={() => onOpenLinkSymbol?.(activeNoteItem.links!.symbol!)}
                >
                  <Code2 size={12.5} />
                  <span>{activeNoteItem.links.symbol}</span>
                </button>
              )}
              {activeNoteItem.links.reg && (
                <button
                  type="button"
                  className="emde-hexdiff-btn"
                  onClick={() => onOpenLinkReg?.(activeNoteItem.links!.reg!)}
                >
                  <Cpu size={12.5} />
                  <span>{activeNoteItem.links.reg}</span>
                </button>
              )}
              {activeNoteItem.links.net && (
                <span className="emde-hex-chip is-struct">NET {activeNoteItem.links.net}</span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
