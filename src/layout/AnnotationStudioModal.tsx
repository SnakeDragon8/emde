import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  CircleDot,
  Highlighter,
  MousePointer2,
  Redo2,
  Save,
  Square,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { AnnotationDocument, AnnotationItem, AnnotationKind } from "@/types/emde";
import {
  ANNOTATION_COLOR_PRESETS,
  clampAnnCoord,
  compositeAnnotatedPng,
  nextAnnotationId,
  nextCalloutNumber,
} from "@/viewer/annotation/annotationComposite";
import { LayeredAnnotationCanvas } from "@/viewer/annotation/LayeredAnnotationCanvas";
import { registerBlockingOverlay } from "@/utils/overlayBus";

type StudioTool = "select" | AnnotationKind;

export interface AnnotationStudioRequest {
  title: string;
  baseImageUrl: string;
  doc: AnnotationDocument;
  onSave: (nextDoc: AnnotationDocument, pngBase64: string | null) => Promise<void>;
}

interface AnnotationStudioModalProps {
  request: AnnotationStudioRequest | null;
  onClose: () => void;
}

export const AnnotationStudioModal: React.FC<AnnotationStudioModalProps> = ({
  request,
  onClose,
}) => {
  const [doc, setDoc] = useState<AnnotationDocument | null>(null);
  const [undoStack, setUndoStack] = useState<AnnotationDocument[]>([]);
  const [redoStack, setRedoStack] = useState<AnnotationDocument[]>([]);
  const [tool, setTool] = useState<StudioTool>("box");
  const [color, setColor] = useState<string>(ANNOTATION_COLOR_PRESETS[0]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [saving, setSaving] = useState(false);

  const stageWrapRef = useRef<HTMLDivElement | null>(null);
  const drawStartRef = useRef<[number, number] | null>(null);
  const drawingIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!request) {
      setDoc(null);
      return;
    }
    setDoc(structuredClone(request.doc));
    setUndoStack([]);
    setRedoStack([]);
    setSelectedId(request.doc.annotations[0]?.id ?? null);
    setZoom(1);
    setTool(request.doc.annotations.length === 0 ? "box" : "select");
  }, [request]);

  useEffect(() => {
    if (!request) return;
    return registerBlockingOverlay("annotation-studio-modal", {
      onEscape: onClose,
    });
  }, [request, onClose]);

  const commitDoc = useCallback((next: AnnotationDocument) => {
    setDoc((prev) => {
      if (prev) {
        setUndoStack((u) => [...u.slice(-49), prev]);
        setRedoStack([]);
      }
      return next;
    });
  }, []);

  const handleUndo = useCallback(() => {
    setUndoStack((u) => {
      if (u.length === 0) return u;
      const last = u[u.length - 1];
      setDoc((cur) => {
        if (cur) setRedoStack((r) => [...r, cur]);
        return last;
      });
      return u.slice(0, -1);
    });
  }, []);

  const handleRedo = useCallback(() => {
    setRedoStack((r) => {
      if (r.length === 0) return r;
      const next = r[r.length - 1];
      setDoc((cur) => {
        if (cur) setUndoStack((u) => [...u, cur]);
        return next;
      });
      return r.slice(0, -1);
    });
  }, []);

  const handleDeleteSelected = useCallback(() => {
    if (!doc || !selectedId) return;
    commitDoc({
      ...doc,
      annotations: doc.annotations.filter((it) => it.id !== selectedId),
    });
    setSelectedId(null);
  }, [commitDoc, doc, selectedId]);

  useEffect(() => {
    if (!request) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        handleRedo();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedId) {
          e.preventDefault();
          handleDeleteSelected();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleDeleteSelected, handleRedo, handleUndo, request, selectedId]);

  if (!request || !doc) return null;

  const selected = doc.annotations.find((it) => it.id === selectedId) ?? null;

  const patchSelected = (patch: Partial<AnnotationItem>) => {
    if (!selected) return;
    commitDoc({
      ...doc,
      annotations: doc.annotations.map((it) => (it.id === selected.id ? { ...it, ...patch } : it)),
    });
  };

  const getNormPoint = (clientX: number, clientY: number): [number, number] | null => {
    const imgEl = stageWrapRef.current?.querySelector(".emde-ann-stage") as HTMLElement | null;
    if (!imgEl) return null;
    const rect = imgEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return [
      clampAnnCoord(((clientX - rect.left) / rect.width) * 1000),
      clampAnnCoord(((clientY - rect.top) / rect.height) * 1000),
    ];
  };

  const handleDrawPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (tool === "select") return;
    const pt = getNormPoint(e.clientX, e.clientY);
    if (!pt) return;
    e.preventDefault();
    e.stopPropagation();

    const id = nextAnnotationId(doc.annotations);
    if (tool === "callout") {
      const num = nextCalloutNumber(doc.annotations);
      const item: AnnotationItem = {
        id,
        type: "callout",
        point: pt,
        number: num,
        color,
        label: `标注 ${num}`,
      };
      commitDoc({ ...doc, annotations: [...doc.annotations, item] });
      setSelectedId(id);
      setTool("select");
      return;
    }

    drawStartRef.current = pt;
    drawingIdRef.current = id;
    const item: AnnotationItem =
      tool === "arrow"
        ? { id, type: "arrow", from: pt, to: pt, color, label: "" }
        : {
            id,
            type: tool,
            rect: [pt[0], pt[1], pt[0], pt[1]],
            color,
            label: tool === "box" ? `区域 ${doc.annotations.length + 1}` : "",
          };
    commitDoc({ ...doc, annotations: [...doc.annotations, item] });
    setSelectedId(id);
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  };

  const handleDrawPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = drawStartRef.current;
    const activeId = drawingIdRef.current;
    if (!start || !activeId) return;
    const pt = getNormPoint(e.clientX, e.clientY);
    if (!pt) return;
    setDoc((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        annotations: prev.annotations.map((it) => {
          if (it.id !== activeId) return it;
          if (it.type === "arrow") {
            return { ...it, from: start, to: pt };
          }
          return {
            ...it,
            rect: [
              Math.min(start[0], pt[0]),
              Math.min(start[1], pt[1]),
              Math.max(start[0], pt[0]),
              Math.max(start[1], pt[1]),
            ],
          };
        }),
      };
    });
  };

  const handleDrawPointerUp = () => {
    if (!drawingIdRef.current) return;
    drawStartRef.current = null;
    drawingIdRef.current = null;
    setTool("select");
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const pngBase64 = await compositeAnnotatedPng(request.baseImageUrl, doc);
      await request.onSave(doc, pngBase64);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="emde-ann-studio-backdrop" data-testid="emde-ann-studio-modal">
      <div className="emde-ann-studio-shell">
        <div className="emde-ann-studio-topbar">
          <div className="emde-ann-studio-title">{request.title || "分层标注工作台"}</div>

          <div className="emde-ann-studio-tools">
            {(
              [
                ["select", "选择", MousePointer2],
                ["box", "框选", Square],
                ["arrow", "箭头", ArrowUpRight],
                ["highlight", "高亮", Highlighter],
                ["callout", "序号", CircleDot],
              ] as const
            ).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                data-testid={`ann-tool-${id}`}
                className={`emde-hexdiff-btn${tool === id ? " is-active" : ""}`}
                onClick={() => setTool(id)}
              >
                <Icon size={13.5} />
                <span>{label}</span>
              </button>
            ))}

            <div className="emde-ann-swatches">
              {ANNOTATION_COLOR_PRESETS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`emde-ann-swatch${color === c ? " is-active" : ""}`}
                  style={{ backgroundColor: c }}
                  onClick={() => setColor(c)}
                  aria-label={c}
                />
              ))}
            </div>

            <button
              type="button"
              className="emde-hexdiff-btn"
              disabled={undoStack.length === 0}
              onClick={handleUndo}
              title="撤回"
            >
              <Undo2 size={13.5} />
            </button>
            <button
              type="button"
              className="emde-hexdiff-btn"
              disabled={redoStack.length === 0}
              onClick={handleRedo}
              title="重做"
            >
              <Redo2 size={13.5} />
            </button>
            <button
              type="button"
              className="emde-hexdiff-btn"
              onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)))}
              title="缩小"
            >
              <ZoomOut size={13.5} />
            </button>
            <span className="emde-hex-stat">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              className="emde-hexdiff-btn"
              onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
              title="放大"
            >
              <ZoomIn size={13.5} />
            </button>
          </div>

          <div className="emde-ann-studio-right">
            <button
              type="button"
              className="emde-hex-action-btn is-primary"
              data-testid="ann-studio-save"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              <Save size={13.5} />
              <span>{saving ? "保存中…" : "保存"}</span>
            </button>
            <button type="button" className="emde-icon-btn" onClick={onClose} aria-label="关闭">
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="emde-ann-studio-body">
          <div
            ref={stageWrapRef}
            className={`emde-ann-studio-viewport${tool !== "select" ? " is-drawing" : ""}`}
            onPointerDown={handleDrawPointerDown}
            onPointerMove={handleDrawPointerMove}
            onPointerUp={handleDrawPointerUp}
          >
            <div
              className="emde-ann-studio-zoom-box"
              style={{ width: `${Math.round(zoom * 100)}%`, maxWidth: `${Math.round(zoom * 920)}px` }}
            >
              <LayeredAnnotationCanvas
                baseImageUrl={request.baseImageUrl}
                alt={request.title}
                doc={doc}
                editable={tool === "select"}
                selectedItemId={selectedId}
                onSelectItem={setSelectedId}
                onChangeItems={(nextItems, commit) => {
                  const nextDoc = { ...doc, annotations: nextItems };
                  if (commit) commitDoc(nextDoc);
                  else setDoc(nextDoc);
                }}
              />
            </div>
          </div>

          <aside className="emde-ann-studio-side">
            <div className="emde-prop-section no-top">
              <div className="emde-prop-section-title">标注 ({doc.annotations.length})</div>
              <div className="emde-ann-item-list">
                {doc.annotations.map((it) => (
                  <button
                    key={it.id}
                    type="button"
                    className={`emde-ann-item-row${it.id === selectedId ? " is-active" : ""}`}
                    onClick={() => setSelectedId(it.id)}
                  >
                    <span
                      className="emde-hex-field-dot"
                      style={{ backgroundColor: it.color || "#e5484d" }}
                    />
                    <span className="emde-ann-item-label">{it.label || it.id}</span>
                    <span className="emde-hex-stat">{it.type}</span>
                  </button>
                ))}
              </div>
            </div>

            {selected && (
              <div className="emde-prop-section">
                <div className="emde-prop-section-title">属性</div>
                <div className="emde-hex-ctrl-grid">
                  <label className="emde-hex-ctrl-row">
                    <span>标签</span>
                    <input
                      type="text"
                      className="emde-hex-ctrl-input"
                      data-testid="ann-prop-label"
                      value={selected.label}
                      onChange={(e) => patchSelected({ label: e.target.value })}
                    />
                  </label>
                  <label className="emde-hex-ctrl-row">
                    <span>说明</span>
                    <input
                      type="text"
                      className="emde-hex-ctrl-input"
                      value={selected.note ?? ""}
                      onChange={(e) => patchSelected({ note: e.target.value || undefined })}
                    />
                  </label>
                  <label className="emde-hex-ctrl-row">
                    <span>C 符号</span>
                    <input
                      type="text"
                      className="emde-hex-ctrl-input"
                      placeholder="如 MX_ADC1_Init"
                      value={selected.links?.symbol ?? ""}
                      onChange={(e) =>
                        patchSelected({
                          links: { ...(selected.links ?? {}), symbol: e.target.value || undefined },
                        })
                      }
                    />
                  </label>
                  <label className="emde-hex-ctrl-row">
                    <span>寄存器</span>
                    <input
                      type="text"
                      className="emde-hex-ctrl-input"
                      placeholder="如 TIM1->BDTR"
                      value={selected.links?.reg ?? ""}
                      onChange={(e) =>
                        patchSelected({
                          links: { ...(selected.links ?? {}), reg: e.target.value || undefined },
                        })
                      }
                    />
                  </label>
                  <label className="emde-hex-ctrl-row">
                    <span>网络名</span>
                    <input
                      type="text"
                      className="emde-hex-ctrl-input"
                      placeholder="如 VDDA"
                      value={selected.links?.net ?? ""}
                      onChange={(e) =>
                        patchSelected({
                          links: { ...(selected.links ?? {}), net: e.target.value || undefined },
                        })
                      }
                    />
                  </label>
                </div>
                <div className="emde-hex-ctrl-actions">
                  <button
                    type="button"
                    className="emde-hex-action-btn"
                    onClick={handleDeleteSelected}
                  >
                    <Trash2 size={13} />
                    <span>删除</span>
                  </button>
                </div>
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
};
