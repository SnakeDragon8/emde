import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CalcBlockResult, CalcOverrideValue, CalcRowResult } from "@/types/emde";

export interface CalcNumericTarget {
  label: string;
  formatted: string;
  value: number;
  hexValue?: string | null;
}

export interface CalcAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface CalcViewerProps {
  result: CalcBlockResult;
  overrides?: Record<string, CalcOverrideValue>;
  readOnly?: boolean;
  onChangeOverride?: (varName: string, value: CalcOverrideValue) => void;
  onResetOverrides?: () => void;
  onWriteBack?: () => void;
  onDoubleClickToSource?: () => void;
  onValueCtrlHover?: (target: CalcNumericTarget, rect: CalcAnchorRect) => void;
  onValueCtrlLeave?: (preserve: boolean) => void;
  onValueCtrlClick?: (
    target: CalcNumericTarget,
    rect: CalcAnchorRect,
    pointer: { x: number; y: number }
  ) => void;
  isCtrlPressed?: () => boolean;
}

function getEditableSeed(
  row: CalcRowResult,
  overrides: Record<string, CalcOverrideValue>
): string {
  const name = row.name ?? "";
  if (name && name in overrides) {
    return String(overrides[name]);
  }
  const expr = row.expression.trim();
  if (expr) return expr;
  if (row.value !== null && row.value !== undefined && Number.isFinite(row.value)) {
    return String(row.value);
  }
  return "0";
}

function parseOverrideCommit(raw: string): CalcOverrideValue | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

export const CalcViewer: React.FC<CalcViewerProps> = React.memo(
  ({
    result,
    overrides = {},
    readOnly = false,
    onChangeOverride,
    onResetOverrides,
    onWriteBack,
    onDoubleClickToSource,
    onValueCtrlHover,
    onValueCtrlLeave,
    onValueCtrlClick,
    isCtrlPressed,
  }) => {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const copiedTimerRef = useRef<number | null>(null);
    const [editingVar, setEditingVar] = useState<string | null>(null);
    const [editDraft, setEditDraft] = useState<string>("");
    const [copiedKey, setCopiedKey] = useState<string | null>(null);

    useEffect(() => {
      return () => {
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = null;
        }
      };
    }, []);

    const hasOverrides = Object.keys(overrides).length > 0;
    const failedAssertions = Math.max(0, result.assertionsTotal - result.assertionsPassed);
    const hasFailure = failedAssertions > 0 || result.errors.length > 0;
    const hasCtrlSupport = Boolean(onValueCtrlHover || onValueCtrlClick);

    const { tuners, consts, kpis, boundAssertions, freeAssertions, rowErrors } = useMemo(() => {
      const nextTuners: CalcRowResult[] = [];
      const nextConsts: CalcRowResult[] = [];
      const nextKpis: CalcRowResult[] = [];
      const allAsserts: CalcRowResult[] = [];
      const nextRowErrors: CalcRowResult[] = [];

      for (const row of result.rows) {
        if (row.kind === "input") {
          if (row.range) nextTuners.push(row);
          else nextConsts.push(row);
          if (row.error) nextRowErrors.push(row);
        } else if (row.kind === "derived" || row.kind === "expr") {
          nextKpis.push(row);
        } else if (row.kind === "assert") {
          allAsserts.push(row);
        }
      }

      const kpiNames = new Set(
        nextKpis.map((k) => k.name).filter((n): n is string => Boolean(n))
      );
      const bound = new Map<string, CalcRowResult[]>();
      const free: CalcRowResult[] = [];

      for (const a of allAsserts) {
        const target = a.assertTarget ?? null;
        if (target && kpiNames.has(target)) {
          const list = bound.get(target);
          if (list) list.push(a);
          else bound.set(target, [a]);
        } else {
          free.push(a);
        }
      }

      return {
        tuners: nextTuners,
        consts: nextConsts,
        kpis: nextKpis,
        boundAssertions: bound,
        freeAssertions: free,
        rowErrors: nextRowErrors,
      };
    }, [result.rows]);

    const beginEdit = useCallback(
      (row: CalcRowResult) => {
        if (readOnly || !row.editable || !row.name || !onChangeOverride) return;
        setEditingVar(row.name);
        setEditDraft(getEditableSeed(row, overrides));
      },
      [readOnly, onChangeOverride, overrides]
    );

    const cancelEdit = useCallback(() => {
      setEditingVar(null);
      setEditDraft("");
    }, []);

    const commitEdit = useCallback(
      (row: CalcRowResult) => {
        const name = row.name ?? "";
        if (!name || !onChangeOverride) {
          cancelEdit();
          return;
        }
        const nextVal = parseOverrideCommit(editDraft);
        setEditingVar(null);
        setEditDraft("");
        if (nextVal === null) return;
        const currentSeed = getEditableSeed(row, overrides);
        if (String(nextVal) === currentSeed) return;
        onChangeOverride(name, nextVal);
      },
      [editDraft, onChangeOverride, overrides, cancelEdit]
    );

    const handleSliderChange = useCallback(
      (name: string, raw: string) => {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
          onChangeOverride?.(name, parsed);
        }
      },
      [onChangeOverride]
    );

    const flashCopied = useCallback((key: string, text: string) => {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).catch(() => {});
      }
      setCopiedKey(key);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1200);
    }, []);

    const handleNumericClick = useCallback(
      (
        copyKey: string,
        copyText: string,
        target: CalcNumericTarget | null,
        e: React.MouseEvent<HTMLButtonElement>
      ) => {
        e.stopPropagation();
        if (
          target &&
          onValueCtrlClick &&
          (e.ctrlKey || e.metaKey || isCtrlPressed?.())
        ) {
          const r = e.currentTarget.getBoundingClientRect();
          onValueCtrlClick(
            target,
            { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
            { x: e.clientX, y: e.clientY }
          );
          return;
        }
        flashCopied(copyKey, copyText);
      },
      [onValueCtrlClick, isCtrlPressed, flashCopied]
    );

    const handleNumericHover = useCallback(
      (target: CalcNumericTarget | null, e: React.MouseEvent<HTMLButtonElement>) => {
        if (!target || !onValueCtrlHover) return;
        if (!(e.ctrlKey || e.metaKey || isCtrlPressed?.())) return;
        const r = e.currentTarget.getBoundingClientRect();
        onValueCtrlHover(target, {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
        });
      },
      [onValueCtrlHover, isCtrlPressed]
    );

    const renderAssertLine = (a: CalcRowResult, compactCondition: boolean) => {
      const ok = a.assertPassed === true && !a.error;
      const condText =
        compactCondition && a.assertCondition
          ? a.assertCondition
          : a.expression.replace(/\+\/-/g, "±");
      const label = ok
        ? condText
        : compactCondition
          ? `要求 ${condText}`
          : `${condText}${a.assertDetail ? ` · ${a.assertDetail}` : ""}`;
      return (
        <div
          key={`a-${a.line}`}
          className={`emde-calc-assert-line${ok ? " is-ok" : " is-fail"}`}
          title={a.error || a.assertDetail || a.expression}
        >
          <span className={`emde-calc-assert-mark${ok ? " is-ok" : " is-fail"}`} aria-hidden="true">
            {ok ? "✓" : "✕"}
          </span>
          <span className="emde-calc-assert-text">{a.error ? `${condText}（${a.error}）` : label}</span>
        </div>
      );
    };

    const headerErrText =
      failedAssertions > 0
        ? `${failedAssertions} 项未满足`
        : result.errors.length > 0
          ? `${result.errors.length} 项异常`
          : null;

    return (
      <div
        ref={rootRef}
        className="emde-calc-root"
        data-testid="emde-calc-viewer"
        data-status={hasFailure ? "error" : "ok"}
        onDoubleClick={(e) => {
          const target = e.target as HTMLElement | null;
          if (target?.closest("button, input, a")) return;
          onDoubleClickToSource?.();
        }}
      >
        <div className="emde-calc-header">
          <div className="emde-calc-header-left">
            <span className="emde-calc-title">{result.title || "工程参数计算"}</span>
          </div>
          <div className="emde-calc-header-right">
            {headerErrText && (
              <span
                className="emde-calc-err-pill"
                data-testid="emde-calc-error-pill"
              >
                {headerErrText}
              </span>
            )}
            {hasOverrides && !readOnly && (
              <>
                <button
                  type="button"
                  className="emde-calc-btn"
                  onClick={() => {
                    cancelEdit();
                    onResetOverrides?.();
                  }}
                >
                  重置
                </button>
                {onWriteBack && (
                  <button
                    type="button"
                    className="emde-calc-btn is-accent"
                    data-testid="emde-calc-writeback"
                    onClick={() => {
                      cancelEdit();
                      onWriteBack();
                    }}
                  >
                    写回源码
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {kpis.length > 0 && (
          <div
            className={`emde-calc-kpi-grid${kpis.length === 1 ? " is-single" : ""}`}
          >
            {kpis.map((row) => {
              const name = row.name ?? "";
              const attached = name ? boundAssertions.get(name) ?? [] : [];
              const anyAssertFailed = attached.some((a) => a.assertPassed !== true || Boolean(a.error));
              const isFail = Boolean(row.error) || anyAssertFailed;
              const copyKey = `kpi-${row.line}`;
              const numericTarget: CalcNumericTarget | null =
                !row.error && row.value !== null && row.value !== undefined && Number.isFinite(row.value)
                  ? {
                      label: name || row.expression,
                      formatted: row.formatted,
                      value: row.value,
                      hexValue: row.hexValue,
                    }
                  : null;

              return (
                <div
                  key={`kpi-${row.line}-${name || row.expression}`}
                  className={`emde-calc-kpi${isFail ? " is-fail" : ""}`}
                >
                  <div className="emde-calc-kpi-top">
                    <span className="emde-calc-kpi-name">{name || "结果"}</span>
                    {row.note && (
                      <span className="emde-calc-kpi-note" title={row.note}>
                        {row.note}
                      </span>
                    )}
                  </div>

                  {row.error ? (
                    <div className="emde-calc-kpi-err">{row.error}</div>
                  ) : (
                    <div className="emde-calc-kpi-val-row">
                      <button
                        type="button"
                        className="emde-calc-kpi-val-btn"
                        title={
                          hasCtrlSupport && numericTarget
                            ? `${row.formatted}（点击复制 · Ctrl 查看进制）`
                            : `${row.formatted}（点击复制）`
                        }
                        onClick={(e) =>
                          handleNumericClick(copyKey, row.formatted, numericTarget, e)
                        }
                        onMouseEnter={(e) => handleNumericHover(numericTarget, e)}
                        onMouseMove={(e) => handleNumericHover(numericTarget, e)}
                        onMouseLeave={() => onValueCtrlLeave?.(true)}
                      >
                        {copiedKey === copyKey ? "已复制" : row.formatted}
                      </button>
                      {row.hexValue && (
                        <button
                          type="button"
                          className="emde-calc-hex-btn"
                          title={
                            hasCtrlSupport && numericTarget
                              ? `${row.hexValue}（点击复制 · Ctrl 查看位宽）`
                              : `${row.hexValue}（点击复制）`
                          }
                          onClick={(e) =>
                            handleNumericClick(
                              `${copyKey}-hex`,
                              row.hexValue!,
                              numericTarget,
                              e
                            )
                          }
                          onMouseEnter={(e) => handleNumericHover(numericTarget, e)}
                          onMouseMove={(e) => handleNumericHover(numericTarget, e)}
                          onMouseLeave={() => onValueCtrlLeave?.(true)}
                        >
                          {copiedKey === `${copyKey}-hex` ? "已复制" : row.hexValue}
                        </button>
                      )}
                    </div>
                  )}

                  <div className="emde-calc-kpi-formula" title={row.expression}>
                    {row.expression}
                  </div>

                  {attached.length > 0 && (
                    <div className="emde-calc-kpi-asserts">
                      {attached.map((a) => renderAssertLine(a, true))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {freeAssertions.length > 0 && (
          <div className="emde-calc-free-asserts">
            {freeAssertions.map((a) => renderAssertLine(a, false))}
          </div>
        )}

        {tuners.length > 0 && (
          <div className="emde-calc-tuners">
            {tuners.map((row) => {
              const name = row.name ?? "";
              const canEdit = !readOnly && row.editable && Boolean(name) && Boolean(onChangeOverride);
              const isEditing = editingVar === name;
              const overrideRaw = name in overrides ? overrides[name] : undefined;
              const liveSliderVal =
                typeof overrideRaw === "number" && Number.isFinite(overrideRaw)
                  ? overrideRaw
                  : row.value ?? row.range!.min;
              const clampedVal = Math.min(
                row.range!.max,
                Math.max(row.range!.min, liveSliderVal)
              );
              const isDirty = row.overridden || name in overrides;

              return (
                <div
                  key={`tuner-${row.line}-${name}`}
                  className={`emde-calc-tuner-row${isDirty ? " is-dirty" : ""}`}
                >
                  <span className="emde-calc-var">{name}</span>
                  <span className="emde-calc-tuner-note" title={row.note ?? undefined}>
                    {row.note ?? ""}
                  </span>
                  {canEdit ? (
                    <input
                      type="range"
                      className={`emde-calc-slider${isDirty ? " is-dirty" : ""}`}
                      min={row.range!.min}
                      max={row.range!.max}
                      step={row.range!.step}
                      value={clampedVal}
                      aria-label={`${name} 调节滑块`}
                      onChange={(e) => handleSliderChange(name, e.target.value)}
                    />
                  ) : (
                    <span className="emde-calc-slider-spacer" />
                  )}

                  {isEditing ? (
                    <input
                      type="text"
                      className="emde-calc-inline-input"
                      aria-label={`${name} 参数值`}
                      value={editDraft}
                      autoFocus
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => setEditDraft(e.target.value)}
                      onBlur={() => commitEdit(row)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitEdit(row);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          cancelEdit();
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className={`emde-calc-val-pill${isDirty ? " is-dirty" : ""}`}
                      aria-label={`${name} 参数值`}
                      disabled={!canEdit}
                      title={
                        canEdit
                          ? `${row.formatted}（点击修改数值）`
                          : row.formatted
                      }
                      onClick={() => beginEdit(row)}
                    >
                      {row.formatted}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {consts.length > 0 && (
          <div className="emde-calc-consts">
            {consts.map((row) => {
              const name = row.name ?? "";
              const canEdit = !readOnly && row.editable && Boolean(name) && Boolean(onChangeOverride);
              const isEditing = editingVar === name;
              const isDirty = row.overridden || name in overrides;
              const hasRowErr = Boolean(row.error);

              if (isEditing) {
                return (
                  <div
                    key={`const-${row.line}-${name}`}
                    className={`emde-calc-const-chip is-editing${isDirty ? " is-dirty" : ""}`}
                  >
                    <span className="emde-calc-const-k">{name}</span>
                    <input
                      type="text"
                      className="emde-calc-const-input"
                      aria-label={`${name} 参数值`}
                      value={editDraft}
                      autoFocus
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => setEditDraft(e.target.value)}
                      onBlur={() => commitEdit(row)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitEdit(row);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          cancelEdit();
                        }
                      }}
                    />
                  </div>
                );
              }

              return (
                <button
                  key={`const-${row.line}-${name}`}
                  type="button"
                  className={`emde-calc-const-chip${isDirty ? " is-dirty" : ""}${hasRowErr ? " is-error" : ""}`}
                  aria-label={`${name} 参数值`}
                  disabled={!canEdit}
                  title={
                    row.error
                      ? row.error
                      : row.note
                        ? canEdit
                          ? `${row.note}（点击修改）`
                          : row.note
                        : canEdit
                          ? `${row.expression}（点击修改）`
                          : row.expression
                  }
                  onClick={() => beginEdit(row)}
                >
                  <span className="emde-calc-const-k">{name}</span>
                  <span className="emde-calc-const-v">{row.formatted}</span>
                </button>
              );
            })}
          </div>
        )}

        {rowErrors.length > 0 && (
          <div className="emde-calc-diagnostics">
            {rowErrors.map((row) => (
              <div key={`rerr-${row.line}`} className="emde-mm-diag is-error">
                {row.name ? `${row.name}：` : ""}
                {row.error}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }
);
