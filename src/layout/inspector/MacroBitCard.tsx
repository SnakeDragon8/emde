import React, { useMemo, useState } from "react";
import { Check, Copy, Pin } from "lucide-react";
import type { MacroEvalResult, SymbolLocation } from "@/types/emde";
import {
  formatNumberRadices,
  formatSetBitsSummary,
  inferNumericFormatOptions,
  openFloatingBitCalculator,
  type FormatRadixOptions,
} from "@/codeblock/engineeringDashboard";
import { hideCtrlHoverPeek } from "@/codeblock/ctrlHoverPeek";

interface MacroBitCardProps {
  macroEval: MacroEvalResult;
  definition: SymbolLocation | null;
  copiedKey: string | null;
  onCopyInline: (key: string, val: string) => void;
  renderInteractiveLine: (text: string) => React.ReactNode;
}

export const MacroBitCard: React.FC<MacroBitCardProps> = React.memo(
  ({ macroEval, definition, copiedKey, onCopyInline, renderInteractiveLine }) => {
    const hasNumeric =
      macroEval.numericValue !== null && Number.isFinite(macroEval.numericValue);

    const initialValue = useMemo(
      () => (hasNumeric ? BigInt(Math.trunc(macroEval.numericValue!)) : null),
      [hasNumeric, macroEval.numericValue]
    );

    const fmtOpts = useMemo(
      () => inferNumericFormatOptions(macroEval.rawBody),
      [macroEval.rawBody]
    );

    const initRadices = useMemo(
      () => (initialValue !== null ? formatNumberRadices(initialValue, fmtOpts) : null),
      [initialValue, fmtOpts]
    );

    const displayBits = useMemo(() => {
      if (!initRadices) return 0;
      if (initRadices.bitWidth <= 8) return 8;
      if (initRadices.bitWidth <= 16) return 16;
      if (initRadices.bitWidth <= 32) return 32;
      return 0;
    }, [initRadices]);

    const lockedFmt = useMemo<FormatRadixOptions>(
      () => ({
        preferredBitWidth: fmtOpts?.preferredBitWidth ?? (displayBits || undefined),
        preferredHexDigits: fmtOpts?.preferredHexDigits,
        preferredBinBits: fmtOpts?.preferredBinBits,
      }),
      [fmtOpts, displayBits]
    );

    const origUnsigned = useMemo(() => {
      if (initialValue === null) return 0n;
      return initialValue >= 0n ? initialValue : BigInt.asUintN(32, initialValue);
    }, [initialValue]);

    const [currentValue, setCurrentValue] = useState<bigint | null>(initialValue);
    const [hoveredBit, setHoveredBit] = useState<number | null>(null);

    const activeValue = currentValue ?? initialValue;
    const radices = useMemo(
      () => (activeValue !== null ? formatNumberRadices(activeValue, lockedFmt) : null),
      [activeValue, lockedFmt]
    );

    const modified = initialValue !== null && activeValue !== null && activeValue !== initialValue;
    const showExpr = Boolean(
      macroEval.expanded &&
        (!initRadices || macroEval.expanded.trim() !== String(macroEval.numericValue))
    );

    const uVal =
      activeValue !== null
        ? activeValue >= 0n
          ? activeValue
          : BigInt.asUintN(32, activeValue)
        : 0n;

    const rowSlices: Array<[number, number]> =
      displayBits === 32
        ? [
            [31, 16],
            [15, 0],
          ]
        : displayBits > 0
        ? [[displayBits - 1, 0]]
        : [];

    const readoutText =
      hoveredBit !== null
        ? `Bit ${hoveredBit} · 0x${(1n << BigInt(hoveredBit)).toString(16).toUpperCase()}`
        : displayBits > 0
        ? formatSetBitsSummary(uVal, displayBits)
        : "";

    const handleToggleBit = (bit: number) => {
      if (initialValue === null) return;
      const nextU = uVal ^ (1n << BigInt(bit));
      setCurrentValue(nextU === origUnsigned ? initialValue : nextU);
    };

    const handleReset = () => {
      setCurrentValue(initialValue);
      setHoveredBit(null);
    };

    const handleTearOff = (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      hideCtrlHoverPeek();
      openFloatingBitCalculator({
        parsed: null,
        macroEval,
        definition,
        initialPinned: true,
        initialValueOverride: activeValue,
        rawCopyText: macroEval.name,
        anchorBox: {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
        },
        pointer: { x: e.clientX, y: e.clientY },
      });
    };

    const tools = radices ? (
      <div className="emde-ctx-macro-tools">
        {modified && (
          <button
            type="button"
            className="emde-nh-reset-btn"
            data-testid="ctx-bit-reset-btn"
            onClick={handleReset}
          >
            重置
          </button>
        )}
        <button
          type="button"
          className="emde-ctx-tool-btn"
          data-testid="ctx-macro-tearoff-btn"
          onClick={handleTearOff}
          title="固定为浮窗"
          aria-label="固定为浮窗"
        >
          <Pin size={12} />
        </button>
      </div>
    ) : null;

    return (
      <div
        className={`emde-ctx-macro-card ${modified ? "is-bit-modified" : ""}`}
        data-testid="ctx-macro-card"
      >
        {showExpr && (
          <div className="emde-ctx-macro-head">
            <div className="emde-ctx-macro-expr">{renderInteractiveLine(macroEval.expanded)}</div>
            {tools}
          </div>
        )}

        {radices && (
          <div className="emde-ctx-macro-vals">
            <button
              type="button"
              className="emde-ctx-val-chip kind-hex"
              onClick={() => onCopyInline("m-hex", radices.hex)}
            >
              <span className="emde-ctx-val-tag">HEX</span>
              <span>{radices.hex}</span>
              {copiedKey === "m-hex" ? <Check size={11.5} /> : <Copy size={11.5} />}
            </button>
            <button
              type="button"
              className="emde-ctx-val-chip kind-dec"
              onClick={() => onCopyInline("m-dec", radices.decUnsigned)}
            >
              <span className="emde-ctx-val-tag">DEC</span>
              <span>{radices.decUnsigned}</span>
              {copiedKey === "m-dec" ? <Check size={11.5} /> : <Copy size={11.5} />}
            </button>
            {radices.decSigned32 && (
              <button
                type="button"
                className="emde-ctx-val-chip kind-i32"
                onClick={() => onCopyInline("m-i32", radices.decSigned32!)}
              >
                <span className="emde-ctx-val-tag">i32</span>
                <span>{radices.decSigned32}</span>
                {copiedKey === "m-i32" ? <Check size={11.5} /> : <Copy size={11.5} />}
              </button>
            )}
            <button
              type="button"
              className="emde-ctx-val-chip kind-bin"
              onClick={() => onCopyInline("m-bin", radices.binGrouped)}
            >
              <span className="emde-ctx-val-tag">BIN</span>
              <span>{radices.binGrouped}</span>
              {copiedKey === "m-bin" ? <Check size={11.5} /> : <Copy size={11.5} />}
            </button>
            {radices.ascii && (
              <button
                type="button"
                className="emde-ctx-val-chip kind-ascii"
                onClick={() => onCopyInline("m-ascii", radices.ascii!)}
              >
                <span className="emde-ctx-val-tag">ASCII</span>
                <span>{radices.ascii}</span>
                {copiedKey === "m-ascii" ? <Check size={11.5} /> : <Copy size={11.5} />}
              </button>
            )}
            {!showExpr && tools}
          </div>
        )}

        {displayBits > 0 && (
          <div className="emde-bit-inspector emde-ctx-bit-inspector" data-testid="ctx-bit-inspector">
            <div className="emde-bit-rows">
              {rowSlices.map(([rowHi, rowLo]) => {
                const nibbles: Array<[number, number]> = [];
                for (let nibHi = rowHi; nibHi >= rowLo; nibHi -= 4) {
                  nibbles.push([nibHi, Math.max(rowLo, nibHi - 3)]);
                }
                return (
                  <div
                    key={`${rowHi}-${rowLo}`}
                    className={`emde-bit-row ${nibbles.length <= 2 ? "is-compact-8" : ""}`}
                  >
                    {nibbles.map(([nibHi, nibLo]) => {
                      const bits: number[] = [];
                      for (let b = nibHi; b >= nibLo; b--) bits.push(b);
                      return (
                        <div key={`${nibHi}-${nibLo}`} className="emde-bit-nibble">
                          <div className="emde-bit-nibble-range">{`[${nibHi}:${nibLo}]`}</div>
                          <div className="emde-bit-cells">
                            {bits.map((b) => {
                              const isOne = ((uVal >> BigInt(b)) & 1n) === 1n;
                              return (
                                <button
                                  key={b}
                                  type="button"
                                  className={`emde-bit-cell ${isOne ? "is-one" : ""}`}
                                  data-bit={b}
                                  onMouseEnter={() => setHoveredBit(b)}
                                  onMouseLeave={() =>
                                    setHoveredBit((prev) => (prev === b ? null : prev))
                                  }
                                  onClick={() => handleToggleBit(b)}
                                >
                                  {isOne ? "1" : "0"}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
            <div className="emde-bit-readout" data-testid="ctx-bit-readout">
              {readoutText}
            </div>
          </div>
        )}
      </div>
    );
  }
);
