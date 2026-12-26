import React, { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import type { RegDiffField, RegDiffResult, ThemeMode } from "@/types/emde";
import { RegBitGrid, type RegBitGridField } from "./RegBitGrid";
import { formatAccessBadge } from "./regRewrite";

export interface RegDiffViewerProps {
  diff: RegDiffResult;
  theme: ThemeMode;
  onInspectRegister?: (query: string) => void;
}

export const RegDiffViewer: React.FC<RegDiffViewerProps> = ({ diff, onInspectRegister }) => {
  const [onlyChanged, setOnlyChanged] = useState(true);
  const [hoverBit, setHoverBit] = useState<number | null>(null);
  const sizeBits = Math.min(32, Math.max(8, diff.sizeBits || 32));
  const displayName = diff.peripheral
    ? `${diff.peripheral}->${diff.registerName}`
    : diff.query;

  const bitToField = useMemo(() => {
    const map = new Map<number, RegDiffField>();
    for (const f of diff.fields) {
      for (let b = f.bitOffset; b < f.bitOffset + f.bitWidth && b < sizeBits; b++) {
        map.set(b, f);
      }
    }
    return map;
  }, [diff.fields, sizeBits]);

  const hoveredField = hoverBit !== null ? bitToField.get(hoverBit) ?? null : null;

  const gridFields: RegBitGridField[] = useMemo(
    () =>
      diff.fields.map((f) => ({
        name: f.name,
        bitOffset: f.bitOffset,
        bitWidth: f.bitWidth,
        description: f.description,
        active: f.changed || f.actualValue !== 0,
      })),
    [diff.fields]
  );

  const shownFields = useMemo(
    () => (onlyChanged ? diff.fields.filter((f) => f.changed) : diff.fields),
    [diff.fields, onlyChanged]
  );

  return (
    <div className="emde-reg-viewer emde-regdiff-viewer" data-testid="emde-regdiff-viewer">
      <div className="emde-reg-header">
        <div className="emde-reg-title-group">
          <button
            type="button"
            className="emde-reg-name-btn"
            onClick={() => onInspectRegister?.(diff.query)}
          >
            {displayName}
          </button>
          {diff.addressHex && <span className="emde-reg-meta-mono">{diff.addressHex}</span>}
          {diff.changedBitCount === 0 ? (
            <span className="emde-hex-verify-badge is-pass">
              <CheckCircle2 size={12} />
              <span>一致 {diff.actualHex}</span>
            </span>
          ) : (
            <span className="emde-hex-verify-badge is-fail">
              <span>
                {diff.expectHex} → {diff.actualHex} · {diff.changedBitCount} 位差异
              </span>
            </span>
          )}
        </div>
        <div className="emde-reg-actions">
          <button
            type="button"
            className={`emde-reg-act-btn${onlyChanged ? " is-active" : ""}`}
            onClick={() => setOnlyChanged((v) => !v)}
          >
            {onlyChanged ? "仅差异" : "全部"}
          </button>
        </div>
      </div>

      {diff.warnings.length > 0 && (
        <div className="emde-hex-warnings">
          {diff.warnings.map((w, i) => (
            <div key={i} className="emde-hex-warn-item">
              <AlertTriangle size={12.5} />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      <RegBitGrid
        sizeBits={sizeBits}
        fields={gridFields}
        liveValue={diff.actualValue >>> 0}
        diffExpectValue={diff.expectValue >>> 0}
        hoveredFieldName={hoveredField?.name ?? null}
        onHoverBit={setHoverBit}
      />

      {shownFields.length > 0 && (
        <div className="emde-reg-list" onMouseLeave={() => setHoverBit(null)}>
          {shownFields.map((f) => {
            const rangeStr =
              f.bitWidth === 1
                ? `[${f.bitOffset}]`
                : `[${f.bitOffset + f.bitWidth - 1}:${f.bitOffset}]`;
            const isHover = hoveredField?.name === f.name;
            const accessTag = formatAccessBadge(f.access);
            return (
              <div
                key={`${f.name}-${f.bitOffset}`}
                className={`emde-reg-row is-diff${f.changed ? " is-diff-row" : ""}${isHover ? " is-hover" : ""}`}
                onMouseEnter={() => setHoverBit(f.bitOffset)}
              >
                <span
                  className={`emde-reg-dot${f.changed ? " is-danger" : f.actualValue !== 0 ? " is-on" : ""}`}
                  aria-hidden="true"
                />
                <span className="emde-reg-r-name">
                  {f.name}
                  {accessTag !== "RW" && <span className="emde-reg-access-tag">{accessTag}</span>}
                </span>
                <span className="emde-reg-r-bits">{rangeStr}</span>
                <span className="emde-reg-r-desc" title={f.description || ""}>
                  {f.description || "—"}
                </span>
                <div className="emde-reg-r-ctrl emde-regdiff-ctrl">
                  <span className="emde-regdiff-exp">
                    {f.expectValue}
                    {f.expectEnum ? ` · ${f.expectEnum}` : ""}
                  </span>
                  <span className="emde-regdiff-arrow">→</span>
                  <span className={f.changed ? "emde-regdiff-act-diff" : "emde-regdiff-act"}>
                    {f.actualValue}
                    {f.actualEnum ? ` · ${f.actualEnum}` : ""}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
