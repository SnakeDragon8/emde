import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileCode2,
  RotateCcw,
} from "lucide-react";
import type {
  DecodedBitField,
  DecodedRegisterEntry,
  RegBlockResult,
  ThemeMode,
} from "@/types/emde";
import { RegBitGrid, type RegBitGridField } from "./RegBitGrid";
import {
  extractFieldBits,
  formatAccessBadge,
  formatFieldMaskC,
  formatRegHexValue,
  formatRegisterAssignmentC,
  setFieldBits,
  toggleBitInReg,
} from "./regRewrite";

export interface RegAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface RegNumericTarget {
  label: string;
  value: number;
  bitWidth: number;
  hexText: string;
  metaRight?: string;
}

export interface RegViewerProps {
  result: RegBlockResult;
  theme: ThemeMode;
  readOnly?: boolean;
  onWriteRegisterValue?: (query: string, nextValue: number, sizeBits: number) => void;
  onInspectRegister?: (query: string) => void;
  onCtrlHoverValue?: (target: RegNumericTarget, rect: RegAnchorRect) => void;
  onCtrlLeaveValue?: (preserve: boolean) => void;
  onCtrlClickValue?: (
    target: RegNumericTarget,
    rect: RegAnchorRect,
    pointer: { x: number; y: number }
  ) => void;
}

/** Auto-focus active fields by default only when a register has more than this many fields. */
const AUTO_FOLD_FIELD_THRESHOLD = 10;

function copyTextFallback(text: string): void {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {});
  }
}

function parseFieldNumericInput(raw: string): number | null {
  const s = raw.trim().replace(/_/g, "");
  if (!s) return null;
  if (/^0[xX][0-9a-fA-F]+$/.test(s)) return Number.parseInt(s.slice(2), 16);
  if (/^0[bB][01]+$/.test(s)) return Number.parseInt(s.slice(2), 2);
  if (/^\d+$/.test(s)) return Number.parseInt(s, 10);
  return null;
}

function isCtrlEvent(e: React.MouseEvent): boolean {
  return (
    e.ctrlKey ||
    e.metaKey ||
    (typeof document !== "undefined" &&
      document.documentElement.classList.contains("emde-ctrl-pressed"))
  );
}

function rectFromEl(el: Element): RegAnchorRect {
  const r = el.getBoundingClientRect();
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
}

interface EnumDropdownState {
  field: DecodedBitField;
  curVal: number;
  rect: RegAnchorRect;
}

const SingleRegisterCard: React.FC<{
  entry: DecodedRegisterEntry;
  readOnly?: boolean;
  onWriteValue?: (query: string, nextValue: number, sizeBits: number) => void;
  onInspect?: (query: string) => void;
  onCtrlHoverValue?: (target: RegNumericTarget, rect: RegAnchorRect) => void;
  onCtrlLeaveValue?: (preserve: boolean) => void;
  onCtrlClickValue?: (
    target: RegNumericTarget,
    rect: RegAnchorRect,
    pointer: { x: number; y: number }
  ) => void;
}> = ({
  entry,
  readOnly,
  onWriteValue,
  onInspect,
  onCtrlHoverValue,
  onCtrlLeaveValue,
  onCtrlClickValue,
}) => {
  const [liveValue, setLiveValue] = useState<number>(entry.value >>> 0);
  const [hoverBit, setHoverBit] = useState<number | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showAllFields, setShowAllFields] = useState<boolean>(false);
  const [openEnum, setOpenEnum] = useState<EnumDropdownState | null>(null);
  const [editingFieldKey, setEditingFieldKey] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<string>("");

  const copyTimerRef = useRef<number | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Close custom enum dropdown cleanly on outside click, Escape, or page scroll
  useEffect(() => {
    if (!openEnum) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (popoverRef.current && popoverRef.current.contains(ev.target as Node)) return;
      setOpenEnum(null);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setOpenEnum(null);
    };
    const onScroll = () => setOpenEnum(null);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [openEnum]);

  // Reset live trial value when underlying code block value changes
  const [trackedBase, setTrackedBase] = useState<number>(entry.value >>> 0);
  if ((entry.value >>> 0) !== trackedBase) {
    setTrackedBase(entry.value >>> 0);
    setLiveValue(entry.value >>> 0);
  }

  const sizeBits = Math.min(32, Math.max(8, entry.sizeBits || 32));
  const isDirty = liveValue !== (entry.value >>> 0);
  const liveHex = formatRegHexValue(liveValue, sizeBits);
  const displayName = entry.peripheral
    ? `${entry.peripheral}->${entry.registerName}`
    : entry.query;
  const regAccessBadge = formatAccessBadge(entry.access);

  const bitToField = useMemo(() => {
    const map = new Map<number, DecodedBitField>();
    for (const f of entry.fields) {
      for (let b = f.bitOffset; b < f.bitOffset + f.bitWidth && b < sizeBits; b++) {
        map.set(b, f);
      }
    }
    return map;
  }, [entry.fields, sizeBits]);

  const hoveredField = hoverBit !== null ? bitToField.get(hoverBit) ?? null : null;

  const gridFields: RegBitGridField[] = useMemo(
    () =>
      entry.fields.map((f) => ({
        name: f.name,
        bitOffset: f.bitOffset,
        bitWidth: f.bitWidth,
        description: f.description,
        active: extractFieldBits(liveValue, f.bitOffset, f.bitWidth) !== 0,
      })),
    [entry.fields, liveValue]
  );

  const { visibleFields, hiddenZeroCount } = useMemo(() => {
    if (showAllFields || entry.fields.length <= AUTO_FOLD_FIELD_THRESHOLD) {
      return { visibleFields: entry.fields, hiddenZeroCount: 0 };
    }
    const active = entry.fields.filter(
      (f) => extractFieldBits(liveValue, f.bitOffset, f.bitWidth) !== 0
    );
    if (active.length === 0 || active.length === entry.fields.length) {
      return { visibleFields: entry.fields, hiddenZeroCount: 0 };
    }
    return {
      visibleFields: active,
      hiddenZeroCount: entry.fields.length - active.length,
    };
  }, [entry.fields, liveValue, showAllFields]);

  const triggerCopy = (key: string, text: string) => {
    copyTextFallback(text);
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1000);
  };

  const regNumericTarget: RegNumericTarget = {
    label: displayName,
    value: liveValue,
    bitWidth: sizeBits,
    hexText: liveHex,
    metaRight: entry.addressHex || undefined,
  };

  const commitInlineEdit = (f: DecodedBitField) => {
    const parsed = parseFieldNumericInput(editDraft);
    if (parsed !== null && Number.isFinite(parsed) && parsed >= 0) {
      const maxVal = f.bitWidth >= 32 ? 0xffffffff : ((1 << f.bitWidth) - 1) >>> 0;
      const clamped = Math.min(maxVal, parsed) >>> 0;
      setLiveValue((v) => setFieldBits(v, f.bitOffset, f.bitWidth, clamped));
    }
    setEditingFieldKey(null);
  };

  const popoverStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!openEnum || typeof window === "undefined") return undefined;
    const estHeight = Math.min(260, openEnum.field.enumeratedValues.length * 28 + 12);
    const spaceBelow = window.innerHeight - openEnum.rect.bottom;
    const openUp = spaceBelow < estHeight && openEnum.rect.top > estHeight;
    const right = Math.max(8, window.innerWidth - openEnum.rect.right);
    return openUp
      ? { position: "fixed", right, bottom: window.innerHeight - openEnum.rect.top + 4 }
      : { position: "fixed", right, top: openEnum.rect.bottom + 4 };
  }, [openEnum]);

  return (
    <div className="emde-reg-card" data-testid="emde-reg-card">
      {/* Compact single-line hardware header */}
      <div className="emde-reg-header">
        <div className="emde-reg-title-group">
          <button
            type="button"
            className="emde-reg-name-btn"
            onClick={() => onInspect?.(entry.query)}
            title={
              [
                displayName,
                entry.addressHex,
                entry.resetHex ? `Reset ${entry.resetHex}` : "",
                entry.description,
              ]
                .filter(Boolean)
                .join(" · ")
            }
          >
            {displayName}
          </button>
          {entry.addressHex && <span className="emde-reg-meta-mono">{entry.addressHex}</span>}
          {entry.chipName && (
            <>
              <span className="emde-reg-meta-dot" aria-hidden="true">·</span>
              <span className="emde-reg-meta-chip">{entry.chipName}</span>
            </>
          )}
          {regAccessBadge !== "RW" && (
            <span className="emde-reg-access-tag">{regAccessBadge}</span>
          )}
          {entry.description && (
            <>
              <span className="emde-reg-meta-dot" aria-hidden="true">·</span>
              <span className="emde-reg-meta-desc" title={entry.description}>
                {entry.description}
              </span>
            </>
          )}
        </div>

        <div className="emde-reg-actions">
          <span
            className={`emde-reg-val-pill${isDirty ? " is-dirty" : ""}`}
            data-testid="emde-reg-value"
            title={
              entry.resetHex
                ? `当前值 ${liveHex}（Reset ${entry.resetHex}）· Ctrl+悬停/单击查位运算`
                : `当前值 ${liveHex} · Ctrl+悬停/单击查位运算`
            }
            onMouseMove={(e) => {
              if (isCtrlEvent(e)) {
                onCtrlHoverValue?.(regNumericTarget, rectFromEl(e.currentTarget));
              }
            }}
            onMouseLeave={(e) => onCtrlLeaveValue?.(isCtrlEvent(e))}
            onClick={(e) => {
              if (isCtrlEvent(e)) {
                e.preventDefault();
                e.stopPropagation();
                onCtrlClickValue?.(regNumericTarget, rectFromEl(e.currentTarget), {
                  x: e.clientX,
                  y: e.clientY,
                });
              }
            }}
          >
            {liveHex}
          </span>
          <button
            type="button"
            className="emde-reg-act-btn"
            onClick={() =>
              triggerCopy(
                "stmt",
                formatRegisterAssignmentC(entry.query, liveValue, sizeBits, entry.value >>> 0)
              )
            }
            title="复制 C 寄存器赋值语句"
          >
            {copiedKey === "stmt" ? <Check size={12} /> : <Copy size={12} />}
            <span>{copiedKey === "stmt" ? "已复制" : "C"}</span>
          </button>
          {isDirty && (
            <>
              <button
                type="button"
                className="emde-reg-act-btn"
                onClick={() => setLiveValue(entry.value >>> 0)}
                title="还原为源码数值"
                aria-label="还原为源码数值"
              >
                <RotateCcw size={12} />
              </button>
              {!readOnly && onWriteValue && (
                <button
                  type="button"
                  className="emde-reg-act-btn is-primary"
                  data-testid="emde-reg-writeback"
                  onClick={() => onWriteValue(entry.query, liveValue, sizeBits)}
                >
                  <FileCode2 size={12} />
                  <span>写回源码</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {entry.warnings.length > 0 && (
        <div className="emde-hex-warnings">
          {entry.warnings.map((w, i) => (
            <div key={i} className="emde-hex-warn-item">
              <AlertTriangle size={12.5} />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {/* Seamless silicon-datasheet bit grid (16-col equal-width + field track + hex nibble ruler) */}
      <RegBitGrid
        sizeBits={sizeBits}
        fields={gridFields}
        liveValue={liveValue}
        baseValue={entry.value >>> 0}
        hoveredFieldName={hoveredField?.name ?? null}
        onHoverBit={setHoverBit}
        onToggleBit={(bit) => setLiveValue((v) => toggleBitInReg(v, bit))}
      />

      {/* B2: Right-aligned interactive property list (status dot + name + [bits] + desc | mask + control) */}
      {entry.fields.length > 0 && (
        <div className="emde-reg-list" data-testid="emde-reg-list" onMouseLeave={() => setHoverBit(null)}>
          {visibleFields.map((f) => {
            const fieldKey = `${f.name}-${f.bitOffset}`;
            const curVal = extractFieldBits(liveValue, f.bitOffset, f.bitWidth);
            const isActive = curVal !== 0;
            const matchedEnum = f.enumeratedValues.find((e) => e.value === curVal);
            const rangeStr =
              f.bitWidth === 1
                ? `[${f.bitOffset}]`
                : `[${f.bitOffset + f.bitWidth - 1}:${f.bitOffset}]`;
            const maskStr = formatFieldMaskC(f.bitOffset, f.bitWidth);
            const isHover = hoveredField?.name === f.name;
            const fieldAccess = formatAccessBadge(f.access);
            const showFieldAccess = fieldAccess !== regAccessBadge;
            const hexShort = `0x${curVal.toString(16).toUpperCase()}`;
            // Avoid redundant 1-word enum echo (e.g. `1 · Enabled` alongside `Enabled`) when field description is richer
            const descText =
              matchedEnum?.description &&
              matchedEnum.description.trim().toLowerCase() !== matchedEnum.name.trim().toLowerCase()
                ? matchedEnum.description
                : f.description || matchedEnum?.description || matchedEnum?.name || "—";

            const fieldNumericTarget: RegNumericTarget = {
              label: `${f.name} ${rangeStr}`,
              value: curVal,
              bitWidth: Math.min(32, Math.max(8, f.bitWidth <= 8 ? 8 : f.bitWidth <= 16 ? 16 : 32)),
              hexText: hexShort,
              metaRight: maskStr,
            };

            return (
              <div
                key={fieldKey}
                data-testid={`reg-field-${f.name}`}
                className={`emde-reg-row${isActive ? " is-active" : ""}${isHover ? " is-hover" : ""}`}
                onMouseEnter={() => setHoverBit(f.bitOffset)}
              >
                <span className={`emde-reg-dot${isActive ? " is-on" : ""}`} aria-hidden="true" />
                <span className="emde-reg-r-name" title={f.name}>
                  {f.name}
                  {showFieldAccess && <span className="emde-reg-access-tag">{fieldAccess}</span>}
                </span>
                <span className="emde-reg-r-bits">{rangeStr}</span>
                <span className="emde-reg-r-desc" title={descText}>
                  {descText}
                </span>
                <button
                  type="button"
                  className={`emde-reg-r-mask${copiedKey === `m-${f.name}` ? " is-copied" : ""}`}
                  onClick={() => triggerCopy(`m-${f.name}`, maskStr)}
                  title={`点击复制掩码 ${maskStr}`}
                >
                  {copiedKey === `m-${f.name}` ? "已复制" : maskStr}
                </button>
                <div className="emde-reg-r-ctrl">
                  {f.enumeratedValues.length > 0 ? (
                    <button
                      type="button"
                      className={`emde-reg-ctrl-pill is-enum${isActive ? " is-active" : ""}${openEnum?.field.name === f.name && openEnum.field.bitOffset === f.bitOffset ? " is-open" : ""}`}
                      aria-haspopup="listbox"
                      aria-expanded={
                        openEnum?.field.name === f.name && openEnum.field.bitOffset === f.bitOffset
                      }
                      onMouseMove={(e) => {
                        if (isCtrlEvent(e)) {
                          onCtrlHoverValue?.(fieldNumericTarget, rectFromEl(e.currentTarget));
                        }
                      }}
                      onMouseLeave={(e) => onCtrlLeaveValue?.(isCtrlEvent(e))}
                      onClick={(e) => {
                        if (isCtrlEvent(e)) {
                          e.preventDefault();
                          e.stopPropagation();
                          onCtrlClickValue?.(fieldNumericTarget, rectFromEl(e.currentTarget), {
                            x: e.clientX,
                            y: e.clientY,
                          });
                          return;
                        }
                        const rect = rectFromEl(e.currentTarget);
                        setOpenEnum((prev) =>
                          prev &&
                          prev.field.name === f.name &&
                          prev.field.bitOffset === f.bitOffset
                            ? null
                            : { field: f, curVal, rect }
                        );
                      }}
                    >
                      <span className="emde-reg-ctrl-num">{curVal}</span>
                      <span className="emde-reg-ctrl-sep">·</span>
                      <span className="emde-reg-ctrl-label">
                        {matchedEnum ? matchedEnum.name : hexShort}
                      </span>
                      <ChevronDown size={11} className="emde-reg-ctrl-chev" />
                    </button>
                  ) : f.bitWidth === 1 ? (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={isActive}
                      aria-label={`${f.name} 切换开关`}
                      className={`emde-reg-switch${isActive ? " is-on" : ""}`}
                      onClick={() => setLiveValue((v) => toggleBitInReg(v, f.bitOffset))}
                    >
                      <span className="emde-reg-sw-track">
                        <span className="emde-reg-sw-thumb" />
                      </span>
                      <span className="emde-reg-sw-num">{curVal}</span>
                    </button>
                  ) : editingFieldKey === fieldKey ? (
                    <input
                      type="text"
                      className="emde-reg-ctrl-input"
                      autoFocus
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      onBlur={() => commitInlineEdit(f)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitInlineEdit(f);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingFieldKey(null);
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className={`emde-reg-ctrl-pill${isActive ? " is-active" : ""}`}
                      title="点击输入十进制或 0x 十六进制；Ctrl+悬停/单击查位运算"
                      onMouseMove={(e) => {
                        if (isCtrlEvent(e)) {
                          onCtrlHoverValue?.(fieldNumericTarget, rectFromEl(e.currentTarget));
                        }
                      }}
                      onMouseLeave={(e) => onCtrlLeaveValue?.(isCtrlEvent(e))}
                      onClick={(e) => {
                        if (isCtrlEvent(e)) {
                          e.preventDefault();
                          e.stopPropagation();
                          onCtrlClickValue?.(fieldNumericTarget, rectFromEl(e.currentTarget), {
                            x: e.clientX,
                            y: e.clientY,
                          });
                          return;
                        }
                        setEditingFieldKey(fieldKey);
                        setEditDraft(curVal >= 10 ? hexShort : String(curVal));
                      }}
                    >
                      <span className="emde-reg-ctrl-num">{curVal}</span>
                      {curVal >= 10 && <span className="emde-reg-ctrl-hex">{hexShort}</span>}
                    </button>
                  )}
                </div>
              </div>
            );
          })}

          {hiddenZeroCount > 0 && (
            <button
              type="button"
              className="emde-reg-fold-foot"
              data-testid="reg-expand-fields"
              onClick={() => setShowAllFields(true)}
            >
              <span>已显示 {visibleFields.length} 个已启用位域</span>
              <span className="emde-reg-fold-link">
                展开其余 {hiddenZeroCount} 个零值位域 <ChevronDown size={12} />
              </span>
            </button>
          )}
          {showAllFields && entry.fields.length > AUTO_FOLD_FIELD_THRESHOLD && (
            <button
              type="button"
              className="emde-reg-fold-foot"
              data-testid="reg-collapse-fields"
              onClick={() => setShowAllFields(false)}
            >
              <span>共 {entry.fields.length} 个位域</span>
              <span className="emde-reg-fold-link">
                仅看已启用位域 <ChevronUp size={12} />
              </span>
            </button>
          )}
        </div>
      )}

      {/* Portal enum menu (zero overflow clipping inside codeblock) */}
      {openEnum &&
        popoverStyle &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            className="emde-reg-enum-popover"
            role="listbox"
            style={popoverStyle}
          >
            {openEnum.field.enumeratedValues.map((ev) => {
              const selected = ev.value === openEnum.curVal;
              return (
                <button
                  key={ev.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`emde-reg-enum-opt${selected ? " is-cur" : ""}`}
                  onClick={() => {
                    setLiveValue((v) =>
                      setFieldBits(v, openEnum.field.bitOffset, openEnum.field.bitWidth, ev.value)
                    );
                    setOpenEnum(null);
                  }}
                >
                  <span className="emde-reg-enum-opt-val">{ev.value}</span>
                  <span className="emde-reg-enum-opt-name">{ev.name}</span>
                  {selected && <Check size={12} className="emde-reg-enum-opt-chk" />}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </div>
  );
};

export const RegViewer: React.FC<RegViewerProps> = ({
  result,
  readOnly,
  onWriteRegisterValue,
  onInspectRegister,
  onCtrlHoverValue,
  onCtrlLeaveValue,
  onCtrlClickValue,
}) => {
  return (
    <div className="emde-reg-viewer" data-testid="emde-reg-viewer">
      {result.warnings.length > 0 && (
        <div className="emde-hex-warnings">
          {result.warnings.map((w, i) => (
            <div key={i} className="emde-hex-warn-item">
              <AlertTriangle size={12.5} />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}
      {result.entries.length === 0 ? (
        <div className="emde-hex-empty">无寄存器</div>
      ) : (
        result.entries.map((entry, idx) => (
          <SingleRegisterCard
            key={`${entry.query}-${idx}`}
            entry={entry}
            readOnly={readOnly}
            onWriteValue={onWriteRegisterValue}
            onInspect={onInspectRegister}
            onCtrlHoverValue={onCtrlHoverValue}
            onCtrlLeaveValue={onCtrlLeaveValue}
            onCtrlClickValue={onCtrlClickValue}
          />
        ))
      )}
    </div>
  );
};
