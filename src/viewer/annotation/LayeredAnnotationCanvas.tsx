import React, { useEffect, useMemo, useRef, useState } from "react";
import { Code2, Cpu } from "lucide-react";
import type { AnnotationDocument, AnnotationItem } from "@/types/emde";
import { clampAnnCoord } from "./annotationComposite";
import { computeAnnotationLayouts, findCollidingAnnotationIds } from "./annotationLayout";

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
  const baseImgRef = useRef<HTMLImageElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<DragMode | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 760, h: 420 });

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 20 && rect.height > 20) {
        setStageSize((prev) =>
          Math.abs(prev.w - rect.width) >= 2 || Math.abs(prev.h - rect.height) >= 2
            ? { w: rect.width, h: rect.height }
            : prev
        );
      }
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [baseImageUrl]);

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

  const selectedItem = selectedItemId
    ? doc.annotations.find((a) => a.id === selectedItemId) ?? null
    : null;
  const hoveredItem =
    hoveredId && hoveredId !== selectedItemId
      ? doc.annotations.find((a) => a.id === hoveredId) ?? null
      : null;
  const activeNoteItem = selectedItem ?? hoveredItem ?? null;

  const stageLayout = useMemo(
    () => computeAnnotationLayouts(doc.annotations, stageSize.w, stageSize.h),
    [doc.annotations, stageSize.w, stageSize.h]
  );
  const focusId = selectedItemId ?? hoveredId;
  const collisionHiddenIds = useMemo(
    () => findCollidingAnnotationIds(focusId, stageLayout),
    [focusId, stageLayout]
  );

  const renderTopOverlayShape = (it: AnnotationItem, variant: "hover" | "selected") => {
    const color = it.color || "#e5484d";
    const isSel = variant === "selected";

    if ((it.type === "box" || it.type === "highlight") && it.rect) {
      const [x1, y1, x2, y2] = it.rect;
      const w = Math.max(2, x2 - x1);
      const h = Math.max(2, y2 - y1);
      return (
        <g key={`top-${variant}-${it.id}`} className={`emde-ann-top-layer is-${variant}`}>
          {isSel && (
            <rect
              x={x1}
              y={y1}
              width={w}
              height={h}
              rx={6}
              fill="none"
              stroke="#ffffff"
              strokeOpacity={0.85}
              strokeWidth={7}
              vectorEffect="non-scaling-stroke"
              pointerEvents="none"
            />
          )}
          <rect
            x={x1}
            y={y1}
            width={w}
            height={h}
            rx={6}
            fill="none"
            stroke={color}
            strokeWidth={isSel ? 4.5 : 3.8}
            vectorEffect="non-scaling-stroke"
            pointerEvents="none"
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
                onClick={(e) => e.stopPropagation()}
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
        <g key={`top-${variant}-${it.id}`} className={`emde-ann-top-layer is-${variant}`}>
          {isSel && (
            <line
              x1={it.from[0]}
              y1={it.from[1]}
              x2={it.to[0]}
              y2={it.to[1]}
              stroke="#ffffff"
              strokeOpacity={0.85}
              strokeWidth={7}
              vectorEffect="non-scaling-stroke"
              pointerEvents="none"
            />
          )}
          <line
            x1={it.from[0]}
            y1={it.from[1]}
            x2={it.to[0]}
            y2={it.to[1]}
            stroke={color}
            strokeWidth={isSel ? 4.5 : 3.8}
            vectorEffect="non-scaling-stroke"
            markerEnd={`url(#ann-arrow-${it.id})`}
            pointerEvents="none"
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
                onClick={(e) => e.stopPropagation()}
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
                onClick={(e) => e.stopPropagation()}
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
  };

  return (
    <div className="emde-ann-canvas-wrap" data-testid="emde-annotation-canvas">
      <div
        ref={stageRef}
        className={`emde-ann-stage${selectedItem ? " has-selection" : ""}`}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onClick={(e) => {
          if (
            e.target === stageRef.current ||
            e.target === svgRef.current ||
            e.target === baseImgRef.current
          ) {
            onSelectItem?.(null);
          }
        }}
      >
        <img
          ref={baseImgRef}
          src={baseImageUrl}
          alt={alt || "标注底图"}
          className="emde-ann-base-img"
          draggable={false}
          onLoad={() => {
            const rect = stageRef.current?.getBoundingClientRect();
            if (rect && rect.width > 20 && rect.height > 20) {
              setStageSize({ w: rect.width, h: rect.height });
            }
          }}
        />

        <svg
          ref={svgRef}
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

          {/* Base interactive shapes stay in stable DOM order to preserve pointer capture & hover stability */}
          {doc.annotations.map((it) => {
            const isSel = it.id === selectedItemId;
            const isHovered = it.id === hoveredId;
            const color = it.color || "#e5484d";

            if ((it.type === "box" || it.type === "highlight") && it.rect) {
              const [x1, y1, x2, y2] = it.rect;
              const w = Math.max(2, x2 - x1);
              const h = Math.max(2, y2 - y1);
              return (
                <g key={it.id} data-ann-id={it.id}>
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
                    className={`emde-ann-shape${editable ? " is-editable" : ""}${isSel ? " is-selected" : ""}${isHovered ? " is-hovered" : ""}`}
                    onMouseEnter={() => setHoveredId(it.id)}
                    onMouseLeave={() => setHoveredId((prev) => (prev === it.id ? null : prev))}
                    onClick={(e) => e.stopPropagation()}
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
                </g>
              );
            }

            if (it.type === "arrow" && it.from && it.to) {
              return (
                <g key={it.id} data-ann-id={it.id}>
                  <line
                    x1={it.from[0]}
                    y1={it.from[1]}
                    x2={it.to[0]}
                    y2={it.to[1]}
                    stroke={color}
                    strokeWidth={isSel ? 4.5 : 3}
                    vectorEffect="non-scaling-stroke"
                    markerEnd={`url(#ann-arrow-${it.id})`}
                    className={`emde-ann-shape${editable ? " is-editable" : ""}${isSel ? " is-selected" : ""}${isHovered ? " is-hovered" : ""}`}
                    onMouseEnter={() => setHoveredId(it.id)}
                    onMouseLeave={() => setHoveredId((prev) => (prev === it.id ? null : prev))}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectItem?.(it.id);
                    }}
                  />
                </g>
              );
            }

            return null;
          })}

          {/* Thin leader lines for annotations shifted to avoid crowding */}
          {doc.annotations.map((it) => {
            const laid = stageLayout.labels.get(it.id);
            if (!laid?.leader) return null;
            const isHidden = collisionHiddenIds.has(it.id);
            const isSel = it.id === selectedItemId;
            const isHovered = it.id === hoveredId;
            const color = it.color || "#e5484d";
            return (
              <line
                key={`ldr-${it.id}`}
                x1={laid.leader.x1}
                y1={laid.leader.y1}
                x2={laid.leader.x2}
                y2={laid.leader.y2}
                stroke={color}
                strokeWidth={isSel ? 1.8 : 1.3}
                strokeDasharray="3 2"
                vectorEffect="non-scaling-stroke"
                pointerEvents="none"
                className={`emde-ann-leader${isSel ? " is-selected" : ""}${isHovered ? " is-hovered" : ""}${isHidden ? " is-collision-hidden" : ""}`}
              />
            );
          })}

          {/* Elevated paint-order overlay so hovered/selected strokes and resize handles always sit on top */}
          {hoveredItem && renderTopOverlayShape(hoveredItem, "hover")}
          {selectedItem && renderTopOverlayShape(selectedItem, "selected")}
        </svg>

        {/* Crisp HTML labels & callout pins (never distorted by non-square image aspect ratio) */}
        <div className="emde-ann-html-overlay">
          {doc.annotations.map((it, idx) => {
            const color = it.color || "#e5484d";
            const isSel = it.id === selectedItemId;
            const isHovered = it.id === hoveredId;
            const isHidden = collisionHiddenIds.has(it.id);

            if (it.type === "callout" && it.point) {
              return (
                <button
                  key={it.id}
                  type="button"
                  data-ann-id={it.id}
                  className={`emde-ann-callout-pin${isSel ? " is-selected" : ""}${isHovered ? " is-hovered" : ""}${isHidden ? " is-collision-hidden" : ""}`}
                  style={{
                    left: `${it.point[0] / 10}%`,
                    top: `${it.point[1] / 10}%`,
                    backgroundColor: color,
                  }}
                  onMouseEnter={() => setHoveredId(it.id)}
                  onMouseLeave={() => setHoveredId((prev) => (prev === it.id ? null : prev))}
                  onClick={(e) => e.stopPropagation()}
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
            const laid = stageLayout.labels.get(it.id);
            if (!laid) return null;

            const leftPct = (laid.x / stageLayout.width) * 100;
            const topPct = (laid.y / stageLayout.height) * 100;

            return (
              <button
                key={`lbl-${it.id}`}
                type="button"
                data-ann-id={it.id}
                className={`emde-ann-label-pill${isSel ? " is-selected" : ""}${isHovered ? " is-hovered" : ""}${isHidden ? " is-collision-hidden" : ""}`}
                style={{
                  left: `${leftPct}%`,
                  top: `${topPct}%`,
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
              className="emde-ann-dot"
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
