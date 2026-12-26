import React, { useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp } from "lucide-react";
import type { HexDiffCell, HexDiffResult, ThemeMode } from "@/types/emde";

const VISIBLE_BLOCKS_BUFFER = 6;

function shortDiffLabel(raw: string): string {
  const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : raw;
}

function isGenericDiffPair(left: string, right: string): boolean {
  const l = shortDiffLabel(left);
  const r = shortDiffLabel(right);
  return (l === "A" && r === "B") || (l === "基准" && r === "对比");
}

function cellClass(cell: HexDiffCell, side: "left" | "right", idx: number): string {
  const mid = idx === 8 ? " is-mid" : "";
  const val = side === "left" ? cell.left : cell.right;
  if (val === null || val === undefined) {
    return `emde-hexdiff-cell kind-gap${mid}`;
  }
  return `emde-hexdiff-cell kind-${cell.kind}${mid}`;
}

export interface HexDiffViewerProps {
  diff: HexDiffResult;
  theme: ThemeMode;
  maxHeight?: number;
}

export const HexDiffViewer: React.FC<HexDiffViewerProps> = ({ diff, maxHeight = 380 }) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const hoveredCellsRef = useRef<HTMLElement[]>([]);
  const lastHoverKeyRef = useRef<string>("");
  const [scrollTop, setScrollTop] = useState(0);
  const [onlyDiffs, setOnlyDiffs] = useState(false);
  const [activeDiffCursor, setActiveDiffCursor] = useState(0);

  const clearHoveredCol = () => {
    if (hoveredCellsRef.current.length > 0) {
      for (const el of hoveredCellsRef.current) el.classList.remove("is-col-hover");
      hoveredCellsRef.current = [];
    }
    lastHoverKeyRef.current = "";
  };

  const handleCellMouseOver = (e: React.MouseEvent<HTMLDivElement>) => {
    const cell = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-diff-col]");
    if (!cell) {
      if (lastHoverKeyRef.current) clearHoveredCol();
      return;
    }
    const block = cell.closest<HTMLElement>("[data-diff-row]");
    const col = cell.dataset.diffCol;
    const row = block?.dataset.diffRow;
    if (!block || col === undefined || row === undefined) return;
    const key = `${row}:${col}`;
    if (key === lastHoverKeyRef.current) return;
    clearHoveredCol();
    lastHoverKeyRef.current = key;
    const matches = Array.from(block.querySelectorAll<HTMLElement>(`[data-diff-col="${col}"]`));
    for (const el of matches) el.classList.add("is-col-hover");
    hoveredCellsRef.current = matches;
  };

  const visibleList = useMemo(
    () => (onlyDiffs ? diff.rows.filter((r) => r.hasDiff) : diff.rows),
    [diff.rows, onlyDiffs]
  );

  const leftName = shortDiffLabel(diff.leftLabel) === "基准" ? "A" : shortDiffLabel(diff.leftLabel);
  const rightName = shortDiffLabel(diff.rightLabel) === "对比" ? "B" : shortDiffLabel(diff.rightLabel);
  const genericPair = isGenericDiffPair(diff.leftLabel, diff.rightLabel);

  // Only show address headers when comparing multi-row buffers or address-aligned Intel HEX files;
  // single-row inline frames starting at 0x0000 stay clutter-free with zero `OFFSET 0000` noise.
  const showAddresses =
    diff.mode === "intelHexAddress" ||
    diff.rows.length > 1 ||
    (diff.rows.length === 1 && diff.rows[0].address !== 0);

  const showByteRuler = diff.mode === "intelHexAddress";

  const blockHeight = showAddresses ? 84 : 62;
  const totalHeight = visibleList.length * blockHeight;
  const viewH = Math.min(maxHeight, Math.max(blockHeight + 8, totalHeight + 8));
  const startIdx = Math.max(0, Math.floor(scrollTop / blockHeight) - VISIBLE_BLOCKS_BUFFER);
  const endIdx = Math.min(
    visibleList.length,
    Math.ceil((scrollTop + viewH) / blockHeight) + VISIBLE_BLOCKS_BUFFER
  );

  const jumpToDiff = (delta: number) => {
    const indices = diff.stats.diffRowIndices;
    if (indices.length === 0 || !scrollRef.current) return;
    const nextCursor = (activeDiffCursor + delta + indices.length) % indices.length;
    setActiveDiffCursor(nextCursor);
    const targetRowIdx = indices[nextCursor];
    const visualIndex = onlyDiffs
      ? visibleList.findIndex((r) => r.rowIndex === targetRowIdx)
      : targetRowIdx;
    if (visualIndex >= 0) {
      scrollRef.current.scrollTop = Math.max(0, visualIndex * blockHeight - blockHeight);
    }
  };

  const addrDigits =
    diff.mode === "intelHexAddress" ||
    (diff.rows.length > 0 && diff.rows[diff.rows.length - 1].address > 0xffff)
      ? 8
      : 4;

  const hasAnyDiff =
    diff.stats.modifiedBytes > 0 || diff.stats.addedBytes > 0 || diff.stats.removedBytes > 0;

  const labelWidthPx = genericPair
    ? 22
    : Math.min(148, Math.max(52, Math.max(leftName.length, rightName.length) * 8 + 8));

  const rulerCols = useMemo(() => {
    const maxCols = visibleList.reduce((acc, r) => Math.max(acc, r.cells.length), 0);
    return Math.min(16, Math.max(0, maxCols));
  }, [visibleList]);

  return (
    <div className="emde-hexdiff-viewer" data-testid="emde-hexdiff-viewer">
      <div className="emde-hex-topbar">
        <div className="emde-hex-meta">
          {diff.mode === "intelHexAddress" && (
            <span className="emde-hex-chip">Intel HEX</span>
          )}
          <span
            className="emde-hex-stat"
            title={genericPair ? undefined : `${diff.leftLabel} → ${diff.rightLabel}`}
          >
            {genericPair
              ? `${diff.stats.leftBytes} B → ${diff.stats.rightBytes} B`
              : `${leftName} (${diff.stats.leftBytes} B) → ${rightName} (${diff.stats.rightBytes} B)`}
          </span>
          {!hasAnyDiff ? (
            <span className="emde-hex-verify-badge is-pass">
              <CheckCircle2 size={12.5} />
              <span>一致</span>
            </span>
          ) : (
            <>
              {diff.stats.modifiedBytes > 0 && (
                <span className="emde-hexdiff-pill is-mod">~{diff.stats.modifiedBytes}</span>
              )}
              {diff.stats.addedBytes > 0 && (
                <span className="emde-hexdiff-pill is-add">+{diff.stats.addedBytes}</span>
              )}
              {diff.stats.removedBytes > 0 && (
                <span className="emde-hexdiff-pill is-del">-{diff.stats.removedBytes}</span>
              )}
            </>
          )}
        </div>
        {diff.rows.length > 1 && (
          <div className="emde-hexdiff-actions">
            <button
              type="button"
              className={`emde-hexdiff-btn${onlyDiffs ? " is-active" : ""}`}
              onClick={() => setOnlyDiffs((v) => !v)}
            >
              仅差异
            </button>
            <button
              type="button"
              className="emde-hexdiff-btn"
              disabled={diff.stats.diffRowIndices.length === 0}
              onClick={() => jumpToDiff(-1)}
              title="上一处差异"
              aria-label="上一处差异"
            >
              <ChevronUp size={13} />
            </button>
            <button
              type="button"
              className="emde-hexdiff-btn"
              disabled={diff.stats.diffRowIndices.length === 0}
              onClick={() => jumpToDiff(1)}
              title="下一处差异"
              aria-label="下一处差异"
            >
              <ChevronDown size={13} />
            </button>
          </div>
        )}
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

      {visibleList.length === 0 ? (
        <div className="emde-hex-empty">字节流一致</div>
      ) : (
        <div
          ref={scrollRef}
          className="emde-hexdiff-scroll"
          style={{ height: `${viewH + (showByteRuler ? 24 : 0)}px` }}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          onMouseOver={handleCellMouseOver}
          onMouseLeave={clearHoveredCol}
        >
          {showByteRuler && rulerCols > 0 && (
            <div className="emde-hexdiff-ruler">
              <span
                className="emde-hexdiff-line-label is-ruler"
                style={{ width: `${labelWidthPx}px` }}
                aria-hidden="true"
              />
              <div className="emde-hexdiff-cells">
                {Array.from({ length: rulerCols }, (_, idx) => (
                  <span
                    key={idx}
                    className={`emde-hexdiff-ruler-col${idx === 8 ? " is-mid" : ""}`}
                  >
                    {idx.toString(16).toUpperCase().padStart(2, "0")}
                  </span>
                ))}
              </div>
            </div>
          )}

          <div style={{ height: `${totalHeight}px`, position: "relative" }}>
            <div
              style={{
                position: "absolute",
                top: `${startIdx * blockHeight + 4}px`,
                left: 0,
                right: 0,
              }}
            >
              {visibleList.slice(startIdx, endIdx).map((row, sliceIdx) => {
                const isLast = startIdx + sliceIdx === visibleList.length - 1;
                return (
                <div
                  key={row.rowIndex}
                  data-diff-row={row.rowIndex}
                  className={`emde-hexdiff-block${row.hasDiff ? " has-diff" : ""}${showAddresses ? " with-addr" : ""}${isLast ? " is-last" : ""}`}
                  style={{ height: `${blockHeight}px` }}
                >
                  {showAddresses && (
                    <div className="emde-hexdiff-block-addr">
                      0x{row.address.toString(16).toUpperCase().padStart(addrDigits, "0")}
                    </div>
                  )}

                  <div className="emde-hexdiff-line">
                    <span
                      className="emde-hexdiff-line-label"
                      style={{ width: `${labelWidthPx}px` }}
                      title={genericPair ? undefined : diff.leftLabel}
                    >
                      {leftName}
                    </span>
                    <div className="emde-hexdiff-cells">
                      {row.cells.map((c, idx) => (
                        <span
                          key={`l-${idx}`}
                          data-diff-col={idx}
                          className={cellClass(c, "left", idx)}
                        >
                          {c.left !== null && c.left !== undefined
                            ? c.left.toString(16).toUpperCase().padStart(2, "0")
                            : "··"}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="emde-hexdiff-line">
                    <span
                      className="emde-hexdiff-line-label"
                      style={{ width: `${labelWidthPx}px` }}
                      title={genericPair ? undefined : diff.rightLabel}
                    >
                      {rightName}
                    </span>
                    <div className="emde-hexdiff-cells">
                      {row.cells.map((c, idx) => (
                        <span
                          key={`r-${idx}`}
                          data-diff-col={idx}
                          className={cellClass(c, "right", idx)}
                        >
                          {c.right !== null && c.right !== undefined
                            ? c.right.toString(16).toUpperCase().padStart(2, "0")
                            : "··"}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
