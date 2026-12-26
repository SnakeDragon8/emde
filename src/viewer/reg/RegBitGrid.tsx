import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";

export interface RegBitGridField {
  name: string;
  bitOffset: number;
  bitWidth: number;
  description?: string | null;
  active: boolean;
}

export interface RegBitGridProps {
  sizeBits: number;
  fields: readonly RegBitGridField[];
  liveValue: number;
  /** Original source register value (RegViewer) to highlight live-flipped bits. */
  baseValue?: number;
  /** Expected value (RegDiffViewer) to render per-bit `exp→act` diff markers. */
  diffExpectValue?: number;
  hoveredFieldName: string | null;
  onHoverBit?: (bit: number | null) => void;
  onToggleBit?: (bit: number) => void;
}

interface RowSegment {
  kind: "field" | "res";
  field?: RegBitGridField;
  hi: number;
  lo: number;
}

function formatRange(hi: number, lo: number): string {
  return hi === lo ? `[${hi}]` : `[${hi}:${lo}]`;
}

function buildRowSegments(
  bitToField: Map<number, RegBitGridField>,
  hi: number,
  lo: number
): RowSegment[] {
  const segs: RowSegment[] = [];
  let b = hi;
  while (b >= lo) {
    const f = bitToField.get(b);
    if (f) {
      const segHi = b;
      while (b >= lo && bitToField.get(b) === f) {
        b--;
      }
      segs.push({ kind: "field", field: f, hi: segHi, lo: b + 1 });
    } else {
      const segHi = b;
      while (b >= lo && !bitToField.has(b)) {
        b--;
      }
      segs.push({ kind: "res", hi: segHi, lo: b + 1 });
    }
  }
  return segs;
}

/**
 * Unified seamless silicon-datasheet bit grid shared across `RegViewer` and `RegDiffViewer`.
 * Renders mathematically equal-width bit cells bonded directly beneath a contiguous field-header
 * track and directly above a 4-bit hex-nibble ruler (zero nested double-boxes, zero inter-bit gaps).
 */
export const RegBitGrid: React.FC<RegBitGridProps> = ({
  sizeBits,
  fields,
  liveValue,
  baseValue,
  diffExpectValue,
  hoveredFieldName,
  onHoverBit,
  onToggleBit,
}) => {
  const [upperExpanded, setUpperExpanded] = useState(false);

  const clampedBits = Math.min(32, Math.max(8, sizeBits || 32));
  const isDiffMode = diffExpectValue !== undefined;

  const bitToField = useMemo(() => {
    const map = new Map<number, RegBitGridField>();
    for (const f of fields) {
      for (let b = f.bitOffset; b < f.bitOffset + f.bitWidth && b < clampedBits; b++) {
        map.set(b, f);
      }
    }
    return map;
  }, [fields, clampedBits]);

  const upperCanCollapse = useMemo(() => {
    if (clampedBits <= 16) return false;
    const upperHasField = fields.some((f) => f.bitOffset + f.bitWidth - 1 >= 16);
    if (upperHasField) return false;
    const liveHi = (liveValue >>> 16) & 0xffff;
    const baseHi = baseValue !== undefined ? (baseValue >>> 16) & 0xffff : 0;
    const expHi = diffExpectValue !== undefined ? (diffExpectValue >>> 16) & 0xffff : 0;
    return liveHi === 0 && baseHi === 0 && expHi === 0;
  }, [clampedBits, fields, liveValue, baseValue, diffExpectValue]);

  const rows = useMemo(() => {
    if (clampedBits <= 8) return [{ hi: clampedBits - 1, lo: 0 }];
    if (clampedBits <= 16) return [{ hi: clampedBits - 1, lo: 0 }];
    if (upperCanCollapse && !upperExpanded) {
      return [{ hi: 15, lo: 0 }];
    }
    return [
      { hi: clampedBits - 1, lo: 16 },
      { hi: 15, lo: 0 },
    ];
  }, [clampedBits, upperCanCollapse, upperExpanded]);

  const renderRow = (hi: number, lo: number) => {
    const colCount = hi - lo + 1;
    const segs = buildRowSegments(bitToField, hi, lo);
    const gridStyle = { gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` };

    const bitNumbers: number[] = [];
    for (let b = hi; b >= lo; b--) {
      bitNumbers.push(b);
    }

    const nibbles: Array<{ nh: number; nl: number; hexChar: string; nz: boolean; diff: boolean }> = [];
    for (let nh = hi; nh >= lo; nh -= 4) {
      const nl = Math.max(lo, nh - 3);
      const width = nh - nl + 1;
      const mask = (1 << width) - 1;
      const nibVal = (liveValue >>> nl) & mask;
      const expNib = isDiffMode ? (diffExpectValue >>> nl) & mask : nibVal;
      nibbles.push({
        nh,
        nl,
        hexChar: nibVal.toString(16).toUpperCase(),
        nz: nibVal !== 0,
        diff: isDiffMode && nibVal !== expNib,
      });
    }

    return (
      <div key={`${hi}-${lo}`} className="emde-reg-srow">
        {/* Track 1: Contiguous field-header segments aligned 1:1 to exact bit spans */}
        <div className="emde-reg-head-grid" style={gridStyle}>
          {segs.map((s) => {
            const span = s.hi - s.lo + 1;
            const isField = s.kind === "field" && s.field !== undefined;
            const f = s.field;
            const active = Boolean(isField && f?.active);
            const hovered = Boolean(isField && f && hoveredFieldName === f.name);
            const label = isField ? f!.name : span >= 3 ? "Reserved" : "";
            return (
              <div
                key={`${s.hi}-${s.lo}`}
                className={`emde-reg-head-seg${isField ? (active ? " is-active" : " is-def") : " is-res"}${hovered ? " is-hover" : ""}`}
                style={{ gridColumn: `span ${span}` }}
                onMouseEnter={() => onHoverBit?.(isField ? s.hi : null)}
                title={
                  isField
                    ? `${f!.name} ${formatRange(f!.bitOffset + f!.bitWidth - 1, f!.bitOffset)}${f!.description ? ` — ${f!.description}` : ""}`
                    : `Reserved ${formatRange(s.hi, s.lo)}`
                }
              >
                {label}
              </div>
            );
          })}
        </div>

        {/* Track 2: Mathematically equal-width bit cells (zero inter-bit gap, zero nested boxes) */}
        <div className="emde-reg-bit-grid" style={gridStyle}>
          {bitNumbers.map((bit) => {
            const owner = bitToField.get(bit);
            const prevOwner = bit < hi ? bitToField.get(bit + 1) : undefined;
            const isFieldStart = bit < hi && owner !== prevOwner;
            const isNibbleSeam = bit < hi && (bit + 1) % 4 === 0;
            const bitVal = ((liveValue >>> bit) & 1) === 1;
            const origVal = baseValue !== undefined ? ((baseValue >>> bit) & 1) === 1 : bitVal;
            const changed = !isDiffMode && bitVal !== origVal;
            const expVal = isDiffMode ? ((diffExpectValue >>> bit) & 1) === 1 : bitVal;
            const isDiffFail = isDiffMode && expVal !== bitVal;
            const isHover = Boolean(owner && hoveredFieldName === owner.name);

            const cls = [
              "emde-reg-bit",
              owner ? "is-def" : "is-res",
              bitVal ? "is-one" : "is-zero",
              owner?.active ? "in-active-field" : "",
              isFieldStart ? "is-field-seam" : "",
              !isFieldStart && isNibbleSeam ? "is-nib-seam" : "",
              changed ? "is-changed" : "",
              isDiffFail ? "is-diff-fail" : "",
              isHover ? "is-field-hover" : "",
            ]
              .filter(Boolean)
              .join(" ");

            const tooltip = isDiffMode
              ? `Bit ${bit}${owner ? ` · ${owner.name}` : ""}: 预期 ${expVal ? 1 : 0} → 实测 ${bitVal ? 1 : 0}`
              : owner
                ? `Bit ${bit} · ${owner.name}${owner.description ? ` — ${owner.description}` : ""}`
                : `Bit ${bit} · Reserved`;

            const displayVal = isDiffFail
              ? `${expVal ? 1 : 0}→${bitVal ? 1 : 0}`
              : bitVal
                ? "1"
                : "0";

            if (onToggleBit) {
              return (
                <button
                  key={bit}
                  type="button"
                  data-testid={`reg-bit-${bit}`}
                  className={cls}
                  onMouseEnter={() => onHoverBit?.(bit)}
                  onClick={() => onToggleBit(bit)}
                  title={tooltip}
                >
                  <span className="emde-reg-bit-num">{bit}</span>
                  <span className="emde-reg-bit-v">{displayVal}</span>
                </button>
              );
            }

            return (
              <div
                key={bit}
                data-testid={`reg-bit-${bit}`}
                className={cls}
                onMouseEnter={() => onHoverBit?.(bit)}
                title={tooltip}
              >
                <span className="emde-reg-bit-num">{bit}</span>
                <span className="emde-reg-bit-v">{displayVal}</span>
              </div>
            );
          })}
        </div>

        {/* Track 3: Quiet 4-bit hex-nibble ruler directly under every 4 bits */}
        <div
          className="emde-reg-nib-grid"
          style={{ gridTemplateColumns: `repeat(${nibbles.length}, minmax(0, 1fr))` }}
        >
          {nibbles.map((n) => (
            <div
              key={`${n.nh}-${n.nl}`}
              className={`emde-reg-nib-foot${n.nz ? " is-nz" : ""}${n.diff ? " is-diff" : ""}`}
            >
              <span className="emde-reg-nib-range">
                [{n.nh}:{n.nl}]
              </span>
              <span className="emde-reg-nib-hex">{n.hexChar}</span>
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div
      className={`emde-reg-map-wrap${rows.length > 1 ? " is-multi" : ""}`}
      onMouseLeave={() => onHoverBit?.(null)}
    >
      {upperCanCollapse && (
        <button
          type="button"
          className="emde-reg-hi-toggle"
          data-testid="reg-upper-toggle"
          onClick={() => setUpperExpanded((v) => !v)}
        >
          <span className="emde-reg-hi-range">[31:16]</span>
          <span className="emde-reg-hi-label">Reserved · 0x0000</span>
          <span className="emde-reg-hi-action">
            {upperExpanded ? (
              <>
                收起高 16 位 <ChevronUp size={12} />
              </>
            ) : (
              <>
                展开高 16 位 <ChevronDown size={12} />
              </>
            )}
          </span>
        </button>
      )}
      {rows.map((r) => renderRow(r.hi, r.lo))}
    </div>
  );
};
