import React from "react";
import { AlertTriangle, Code2, Cpu, Maximize2, Trash2 } from "lucide-react";
import type { AnnotationDocument, AnnotationItem, LoadedAnnotationSidecar } from "@/types/emde";
import { ANNOTATION_COLOR_PRESETS } from "@/viewer/annotation/annotationComposite";

export interface AnnotationInspectorPaneProps {
  annFile: string;
  layerCount?: number;
  loaded?: LoadedAnnotationSidecar | null;
  selectedItemId?: string | null;
  onSelectItem?: (id: string | null) => void;
  onUpdateDoc?: (doc: AnnotationDocument) => void;
  onOpenStudio?: () => void;
  onOpenLinkSymbol?: (symbol: string) => void;
  onOpenLinkReg?: (reg: string) => void;
}

export const AnnotationInspectorPane: React.FC<AnnotationInspectorPaneProps> = ({
  annFile,
  layerCount,
  loaded,
  selectedItemId,
  onSelectItem,
  onUpdateDoc,
  onOpenStudio,
  onOpenLinkSymbol,
  onOpenLinkReg,
}) => {
  const doc = loaded?.doc ?? null;
  const items = doc?.annotations ?? [];
  const selected = items.find((i) => i.id === selectedItemId) ?? null;

  const patchItem = (id: string, patch: Partial<AnnotationItem>) => {
    if (!doc || !onUpdateDoc) return;
    onUpdateDoc({
      ...doc,
      annotations: doc.annotations.map((it) => (it.id === id ? { ...it, ...patch } : it)),
    });
  };

  const deleteItem = (id: string) => {
    if (!doc || !onUpdateDoc) return;
    onUpdateDoc({
      ...doc,
      annotations: doc.annotations.filter((it) => it.id !== id),
    });
    onSelectItem?.(null);
  };

  return (
    <div className="emde-prop-group emde-ann-inspector" data-testid="emde-ann-inspector">
      <div className="emde-prop-section no-top">
        <div className="emde-prop-section-title">标注</div>
        <div className="emde-prop-kv-card">
          <div className="emde-prop-kv-row">
            <span className="emde-prop-kv-key">文件</span>
            <span className="emde-prop-kv-val" title={annFile}>
              {annFile}
            </span>
          </div>
          <div className="emde-prop-kv-row">
            <span className="emde-prop-kv-key">数量</span>
            <span className="emde-prop-kv-val">{doc ? doc.annotations.length : layerCount ?? 0}</span>
          </div>
          {loaded && (
            <div className="emde-prop-kv-row">
              <span className="emde-prop-kv-key">底图</span>
              <span className="emde-prop-kv-val">{loaded.doc.baseImage}</span>
            </div>
          )}
        </div>

        {loaded?.baseHashDrifted && (
          <div className="emde-hex-warn-item" style={{ marginTop: 8 }}>
            <AlertTriangle size={13} />
            <span>底图已变更，请复核标注位置</span>
          </div>
        )}

        {onOpenStudio && (
          <div className="emde-hex-ctrl-actions">
            <button type="button" className="emde-hex-action-btn is-primary" onClick={onOpenStudio}>
              <Maximize2 size={13} />
              <span>编辑标注</span>
            </button>
          </div>
        )}
      </div>

      {items.length > 0 && (
        <div className="emde-prop-section">
          <div className="emde-prop-section-title">标注项</div>
          <div className="emde-ann-item-list">
            {items.map((it) => {
              const isSel = it.id === selectedItemId;
              return (
                <button
                  key={it.id}
                  type="button"
                  className={`emde-ann-item-row${isSel ? " is-active" : ""}`}
                  onClick={() => onSelectItem?.(it.id)}
                >
                  <span
                    className="emde-ann-dot"
                    style={{ backgroundColor: it.color || "#e5484d" }}
                  />
                  <span className="emde-ann-item-label">{it.label || it.id}</span>
                  <span className="emde-hex-stat">
                    {it.type === "box"
                      ? "框选"
                      : it.type === "arrow"
                      ? "箭头"
                      : it.type === "highlight"
                      ? "高亮"
                      : "序号"}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {selected && (
        <div className="emde-prop-section">
          <div className="emde-prop-section-title">属性</div>
          <div className="emde-hex-ctrl-grid">
            <label className="emde-hex-ctrl-row">
              <span>标签</span>
              <input
                type="text"
                className="emde-hex-ctrl-input"
                value={selected.label}
                onChange={(e) => patchItem(selected.id, { label: e.target.value })}
              />
            </label>
            <label className="emde-hex-ctrl-row">
              <span>说明</span>
              <input
                type="text"
                className="emde-hex-ctrl-input"
                value={selected.note ?? ""}
                onChange={(e) => patchItem(selected.id, { note: e.target.value || undefined })}
              />
            </label>
            <div className="emde-hex-ctrl-row">
              <span>颜色</span>
              <div className="emde-ann-swatches">
                {ANNOTATION_COLOR_PRESETS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`emde-ann-swatch${selected.color === c ? " is-active" : ""}`}
                    style={{ backgroundColor: c }}
                    onClick={() => patchItem(selected.id, { color: c })}
                    aria-label={c}
                  />
                ))}
              </div>
            </div>
            <label className="emde-hex-ctrl-row">
              <span>符号</span>
              <input
                type="text"
                className="emde-hex-ctrl-input"
                placeholder="如 MX_ADC1_Init"
                value={selected.links?.symbol ?? ""}
                onChange={(e) =>
                  patchItem(selected.id, {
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
                placeholder="如 ADC1->CR2"
                value={selected.links?.reg ?? ""}
                onChange={(e) =>
                  patchItem(selected.id, {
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
                  patchItem(selected.id, {
                    links: { ...(selected.links ?? {}), net: e.target.value || undefined },
                  })
                }
              />
            </label>
          </div>

          <div className="emde-hex-ctrl-actions">
            {selected.links?.symbol && onOpenLinkSymbol && (
              <button
                type="button"
                className="emde-hex-action-btn"
                onClick={() => onOpenLinkSymbol(selected.links!.symbol!)}
              >
                <Code2 size={12.5} />
                <span>查符号</span>
              </button>
            )}
            {selected.links?.reg && onOpenLinkReg && (
              <button
                type="button"
                className="emde-hex-action-btn"
                onClick={() => onOpenLinkReg(selected.links!.reg!)}
              >
                <Cpu size={12.5} />
                <span>查寄存器</span>
              </button>
            )}
            {onUpdateDoc && (
              <button
                type="button"
                className="emde-hex-action-btn"
                onClick={() => deleteItem(selected.id)}
                title="删除此标注"
              >
                <Trash2 size={12.5} />
                <span>删除</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
