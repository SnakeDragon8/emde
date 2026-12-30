import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MemBarSegment, MemMapResult, MemRegionResult } from "@/types/emde";

export interface MemMapAddrTarget {
  label: string;
  addressHex: string;
  addressValue: number;
}

export interface MemMapAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface MemMapViewerProps {
  result: MemMapResult;
  onDoubleClickToSource?: () => void;
  onAddrCtrlHover?: (target: MemMapAddrTarget, rect: MemMapAnchorRect) => void;
  onAddrCtrlLeave?: (preserve: boolean) => void;
  onAddrCtrlClick?: (
    target: MemMapAddrTarget,
    rect: MemMapAnchorRect,
    pointer: { x: number; y: number }
  ) => void;
  isCtrlPressed?: () => boolean;
}

type StackItem =
  | {
      kind: "region";
      key: string;
      start: number;
      end: number;
      startHex: string;
      endHexInclusive: string;
      sizeLabel: string;
      sharePct: number;
      region: MemRegionResult;
    }
  | {
      kind: "gap";
      key: string;
      start: number;
      end: number;
      startHex: string;
      endHexInclusive: string;
      sizeLabel: string;
      sharePct: number;
      segment: MemBarSegment;
    };

const REGION_ACCENT_VARS = [
  "var(--emde-mm-0)",
  "var(--emde-mm-1)",
  "var(--emde-mm-2)",
  "var(--emde-mm-3)",
  "var(--emde-mm-4)",
  "var(--emde-mm-5)",
] as const;

function formatPct(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return "0%";
  if (pct >= 99.95) return "100%";
  if (pct < 1) return `${pct.toFixed(1)}%`;
  const rounded = Math.round(pct * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

function computeBlockMinHeight(item: StackItem): number {
  if (item.kind === "gap") return 34;
  const clamped = Math.max(0, Math.min(100, item.sharePct));
  return Math.round(48 + Math.pow(clamped / 100, 0.68) * 36);
}

function buildStackItems(result: MemMapResult): StackItem[] {
  const items: StackItem[] = [];
  for (const r of result.regions) {
    items.push({
      kind: "region",
      key: `reg-${r.index}-${r.name}`,
      start: r.start,
      end: r.end,
      startHex: r.startHex,
      endHexInclusive: r.endHexInclusive,
      sizeLabel: r.sizeLabel,
      sharePct: r.sharePct,
      region: r,
    });
  }
  for (const seg of result.segments) {
    if (seg.kind !== "gap") continue;
    items.push({
      kind: "gap",
      key: `gap-${seg.start}-${seg.end}`,
      start: seg.start,
      end: seg.end,
      startHex: seg.startHex,
      endHexInclusive: seg.endHexInclusive,
      sizeLabel: seg.sizeLabel,
      sharePct: seg.sharePct,
      segment: seg,
    });
  }
  items.sort((a, b) => a.start - b.start || a.end - b.end);
  return items;
}

export const MemMapViewer: React.FC<MemMapViewerProps> = React.memo(
  ({
    result,
    onDoubleClickToSource,
    onAddrCtrlHover,
    onAddrCtrlLeave,
    onAddrCtrlClick,
    isCtrlPressed,
  }) => {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const copiedTimerRef = useRef<number | null>(null);
    const [selectedKey, setSelectedKey] = useState<string | null>(null);
    const [copiedKey, setCopiedKey] = useState<string | null>(null);

    const items = useMemo(() => buildStackItems(result), [result]);
    const hasErrors = result.errors.length > 0;

    useEffect(() => {
      return () => {
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = null;
        }
      };
    }, []);

    // Clear selection when clicking anywhere outside this MemMap card
    useEffect(() => {
      if (!selectedKey) return;
      const onDocMouseDown = (ev: MouseEvent) => {
        if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
          setSelectedKey(null);
        }
      };
      document.addEventListener("mousedown", onDocMouseDown);
      return () => document.removeEventListener("mousedown", onDocMouseDown);
    }, [selectedKey]);

    const handleAddrClick = useCallback(
      (btnKey: string, target: MemMapAddrTarget, e: React.MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        if (onAddrCtrlClick && (e.ctrlKey || e.metaKey || isCtrlPressed?.())) {
          const r = e.currentTarget.getBoundingClientRect();
          onAddrCtrlClick(
            target,
            {
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
            },
            { x: e.clientX, y: e.clientY }
          );
          return;
        }
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(target.addressHex).catch(() => {});
        }
        setCopiedKey(btnKey);
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = window.setTimeout(() => {
          copiedTimerRef.current = null;
          setCopiedKey((cur) => (cur === btnKey ? null : cur));
        }, 1200);
      },
      [onAddrCtrlClick, isCtrlPressed]
    );

    const handleAddrEnter = useCallback(
      (target: MemMapAddrTarget, e: React.MouseEvent<HTMLButtonElement>) => {
        if (!onAddrCtrlHover) return;
        if (!(e.ctrlKey || e.metaKey || isCtrlPressed?.())) return;
        const r = e.currentTarget.getBoundingClientRect();
        onAddrCtrlHover(target, {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
        });
      },
      [onAddrCtrlHover, isCtrlPressed]
    );

    const headerTitle = result.title || result.bank || "Memory Map";
    const showBankChip =
      Boolean(result.title && result.bank) &&
      !result.title!.toLowerCase().includes(result.bank!.toLowerCase());

    const summaryParts: string[] = [result.totalLabel];
    if (result.regions.length > 0) {
      summaryParts.push(`${result.regions.length} 分区`);
    }
    if (result.freeBytes > 0) {
      summaryParts.push(`空闲 ${result.freeLabel}`);
    }

    const hasCtrlSupport = Boolean(onAddrCtrlHover || onAddrCtrlClick);

    const renderAxisButton = (
      btnKey: string,
      label: string,
      hex: string,
      val: number,
      posClass: "is-top" | "is-bot",
      isConflict = false
    ) => (
      <button
        type="button"
        className={`emde-mm-axis-btn ${posClass}${isConflict ? " is-conflict" : ""}`}
        title={hasCtrlSupport ? `${hex}（点击复制 · Ctrl 查看进制）` : `${hex}（点击复制）`}
        onClick={(e) => handleAddrClick(btnKey, { label, addressHex: hex, addressValue: val }, e)}
        onMouseEnter={(e) => handleAddrEnter({ label, addressHex: hex, addressValue: val }, e)}
        onMouseMove={(e) => handleAddrEnter({ label, addressHex: hex, addressValue: val }, e)}
        onMouseLeave={() => onAddrCtrlLeave?.(true)}
      >
        {copiedKey === btnKey ? "已复制" : hex}
      </button>
    );

    return (
      <div
        ref={rootRef}
        className="emde-mm-root"
        data-testid="emde-memmap-viewer"
        data-status={hasErrors ? "error" : "ok"}
        onClick={(e) => {
          const target = e.target as HTMLElement | null;
          if (!target?.closest(".emde-mm-row")) {
            setSelectedKey(null);
          }
        }}
        onDoubleClick={(e) => {
          const target = e.target as HTMLElement | null;
          if (target?.closest("button, a, input")) return;
          onDoubleClickToSource?.();
        }}
      >
        <div className="emde-mm-header">
          <div className="emde-mm-header-left">
            <span className="emde-mm-title">{headerTitle}</span>
            {showBankChip && <span className="emde-mm-chip">{result.bank}</span>}
          </div>
          <div className="emde-mm-header-right">
            <span className="emde-mm-summary" data-testid="emde-memmap-status">
              {summaryParts.join(" · ")}
            </span>
            {hasErrors && (
              <span className="emde-mm-err-pill" data-testid="emde-memmap-error-pill">
                {result.errors.length} 项校验异常
              </span>
            )}
          </div>
        </div>

        {items.length > 0 && (
          <div className="emde-mm-stack" role="list" aria-label="内存地址分区栈">
            {items.map((item, idx) => {
              const prev = idx > 0 ? items[idx - 1] : null;
              const next = idx + 1 < items.length ? items[idx + 1] : null;
              const isLast = idx === items.length - 1;
              const overlapWithPrev = prev !== null && item.start < prev.end;
              const hasBreakBefore = prev !== null && item.start !== prev.end;
              const hasBreakAfter = next !== null && next.start !== item.end;
              const showBottomAddr = isLast || hasBreakAfter;
              const isSelected = selectedKey === item.key;
              const minHeight = computeBlockMinHeight(item);
              const breakClasses = `${hasBreakBefore ? " has-break-before" : ""}${hasBreakAfter ? " has-break-after" : ""}`;

              if (item.kind === "gap") {
                return (
                  <div
                    key={item.key}
                    role="listitem"
                    className={`emde-mm-row is-gap${breakClasses}${isSelected ? " is-selected" : ""}`}
                    style={{ minHeight: `${minHeight}px` }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedKey((cur) => (cur === item.key ? null : item.key));
                    }}
                  >
                    <div className="emde-mm-axis">
                      {renderAxisButton(
                        `${item.key}-top`,
                        "空闲起始地址",
                        item.startHex,
                        item.start,
                        "is-top"
                      )}
                      <span className="emde-mm-tick is-top" aria-hidden="true" />
                      {showBottomAddr && (
                        <>
                          {renderAxisButton(
                            `${item.key}-bot`,
                            "空闲结束地址",
                            item.endHexInclusive,
                            Math.max(0, item.end - 1),
                            "is-bot"
                          )}
                          <span className="emde-mm-tick is-bot" aria-hidden="true" />
                        </>
                      )}
                    </div>

                    <div className="emde-mm-block is-gap">
                      <div className="emde-mm-block-top">
                        <span className="emde-mm-block-name is-muted">未分配空闲</span>
                        <span className="emde-mm-block-size">{item.sizeLabel}</span>
                      </div>
                    </div>

                    <div className="emde-mm-detail">
                      <span className="emde-mm-detail-note is-muted">
                        {item.startHex} – {item.endHexInclusive}
                      </span>
                      <span className="emde-mm-detail-cap is-muted">{item.sizeLabel}</span>
                    </div>
                  </div>
                );
              }

              const r = item.region;
              const accent = REGION_ACCENT_VARS[r.colorSlot % REGION_ACCENT_VARS.length];
              const isErr = r.hasOverlap || r.hasOverflow || r.hasUnderflow;
              const blockStyle = isErr
                ? undefined
                : ({
                    "--mm-accent": accent,
                  } as React.CSSProperties);

              return (
                <div
                  key={item.key}
                  role="listitem"
                  className={`emde-mm-row${breakClasses}${isSelected ? " is-selected" : ""}${isErr ? " is-error" : ""}`}
                  style={{ minHeight: `${minHeight}px` }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedKey((cur) => (cur === item.key ? null : item.key));
                  }}
                >
                  <div className="emde-mm-axis">
                    {renderAxisButton(
                      `${item.key}-top`,
                      `${r.name} 起始地址`,
                      item.startHex,
                      item.start,
                      "is-top",
                      overlapWithPrev || r.hasUnderflow
                    )}
                    <span
                      className={`emde-mm-tick is-top${overlapWithPrev || r.hasUnderflow ? " is-conflict" : ""}`}
                      aria-hidden="true"
                    />
                    {showBottomAddr && (
                      <>
                        {renderAxisButton(
                          `${item.key}-bot`,
                          `${r.name} 结束地址`,
                          item.endHexInclusive,
                          Math.max(0, item.end - 1),
                          "is-bot",
                          r.hasOverflow || (next !== null && next.start < item.end)
                        )}
                        <span
                          className={`emde-mm-tick is-bot${
                            r.hasOverflow || (next !== null && next.start < item.end)
                              ? " is-conflict"
                              : ""
                          }`}
                          aria-hidden="true"
                        />
                      </>
                    )}
                  </div>

                  <div
                    className={`emde-mm-block${isErr ? " is-error" : ""}`}
                    style={blockStyle}
                  >
                    <div className="emde-mm-block-top">
                      <span className="emde-mm-block-name">{r.name}</span>
                      <span className="emde-mm-block-size">{r.sizeLabel}</span>
                    </div>
                    {r.usedPct !== null && r.usedPct !== undefined && (
                      <div className="emde-mm-block-usage">
                        <span className="emde-mm-usage-track">
                          <span
                            className="emde-mm-usage-fill"
                            style={{
                              width: `${Math.min(100, Math.max(0, r.usedPct))}%`,
                              background: isErr ? "var(--emde-danger)" : accent,
                            }}
                          />
                        </span>
                        <span className="emde-mm-usage-pct">{formatPct(r.usedPct)}</span>
                      </div>
                    )}
                  </div>

                  <div className="emde-mm-detail">
                    <div className="emde-mm-detail-left">
                      {r.access && <span className="emde-mm-perm">{r.access}</span>}
                      {r.hasOverlap && <span className="emde-mm-tag is-error">重叠</span>}
                      {r.hasOverflow && <span className="emde-mm-tag is-error">越界</span>}
                      {r.hasUnderflow && <span className="emde-mm-tag is-error">低于基址</span>}
                      {r.note ? (
                        <span className="emde-mm-detail-note">{r.note}</span>
                      ) : (
                        <span className="emde-mm-detail-note is-muted">
                          {r.startHex} – {r.endHexInclusive}
                        </span>
                      )}
                    </div>
                    <div className="emde-mm-detail-right">
                      <span className="emde-mm-detail-cap">
                        {r.usedLabel ? `${r.usedLabel} / ${r.sizeLabel}` : r.sizeLabel}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {(result.errors.length > 0 || result.warnings.length > 0) && (
          <div className="emde-mm-diagnostics">
            {result.errors.map((err, i) => (
              <div key={`err-${i}`} className="emde-mm-diag is-error">
                {err}
              </div>
            ))}
            {result.warnings.map((w, i) => (
              <div key={`warn-${i}`} className="emde-mm-diag is-warn">
                {w}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }
);
