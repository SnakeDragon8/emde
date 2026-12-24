import React, { useState } from "react";
import { Check } from "lucide-react";
import type {
  AbiSpec,
  ContextMenuEntry,
  StructFieldLayout,
  StructLayout,
} from "@/types/emde";
import { writeClipboardSafe } from "@/utils/copyFeedback";

export interface StructFieldMenuOptions {
  fieldName: string;
  structName: string;
  nestedStruct?: string | null;
  onCopyFieldInfo: () => void;
  onCopyFieldName: () => void;
  onCopyStructName: () => void;
  onEnterNested?: () => void;
}

export function buildStructFieldMenu(opts: StructFieldMenuOptions): ContextMenuEntry[] {
  const items: ContextMenuEntry[] = [
    {
      id: "struct-copy-info",
      label: "复制",
      run: opts.onCopyFieldInfo,
    },
    {
      id: "struct-copy-name",
      label: "复制名称",
      run: opts.onCopyFieldName,
    },
    {
      id: "struct-copy-type",
      label: "复制结构体名",
      run: opts.onCopyStructName,
    },
  ];
  if (opts.nestedStruct && opts.onEnterNested) {
    items.push({
      id: "struct-enter-nested",
      label: "查看布局",
      dividerBefore: true,
      run: opts.onEnterNested,
    });
  }
  return items;
}

interface StructGridSegment {
  fieldKey: string;
  field: StructFieldLayout;
  colorIdx: number;
  startCol: number;
  span: number;
  isFirstSeg: boolean;
  isLastSeg: boolean;
}

interface StructGridRow {
  rowOffset: number;
  segments: StructGridSegment[];
}

function buildStructGridRows(
  st: StructLayout,
  rowBytes: number,
  fieldColorMap: Map<string, number>
): StructGridRow[] {
  const rowMap = new Map<number, StructGridSegment[]>();
  const MAX_RENDER_BYTES = 64;

  for (const f of st.fields) {
    if (f.offset >= MAX_RENDER_BYTES) break;
    const fk = `${st.name}:${f.offset}:${f.name}`;
    const colorIdx = fieldColorMap.get(`${f.offset}:${f.name}`) ?? 0;
    const clampedEnd = Math.min(f.offset + Math.min(f.size, 32), MAX_RENDER_BYTES);
    let cursor = f.offset;
    let segIdx = 0;

    while (cursor < clampedEnd) {
      const rowIdx = Math.floor(cursor / rowBytes);
      const rowStart = rowIdx * rowBytes;
      const startCol = cursor - rowStart;
      const take = Math.min(rowBytes - startCol, clampedEnd - cursor);
      const nextCursor = cursor + take;
      const seg: StructGridSegment = {
        fieldKey: fk,
        field: f,
        colorIdx,
        startCol,
        span: take,
        isFirstSeg: segIdx === 0,
        isLastSeg: nextCursor >= clampedEnd,
      };
      const arr = rowMap.get(rowStart) ?? [];
      arr.push(seg);
      rowMap.set(rowStart, arr);
      cursor = nextCursor;
      segIdx += 1;
    }
  }

  return Array.from(rowMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([rowOffset, segments]) => ({ rowOffset, segments }));
}

export interface StructLayoutPaneProps {
  structLayouts: StructLayout[];
  structSourceLabel: string;
  selectedStructName: string;
  focusedStructTarget: { structName: string; fieldName?: string } | null;
  clearedFocusField: boolean;
  activeAbi: AbiSpec;
  copiedKey: string | null;
  onSelectStruct: (name: string) => void;
  onClearFocusField: () => void;
  onChangeAbi: (abi: AbiSpec) => void;
  onCopyInline: (key: string, val: string) => void;
  onOpenContextMenu?: (x: number, y: number, items: ContextMenuEntry[]) => void;
}

export const StructLayoutPane: React.FC<StructLayoutPaneProps> = React.memo(
  ({
    structLayouts,
    structSourceLabel,
    selectedStructName,
    focusedStructTarget,
    clearedFocusField,
    activeAbi,
    copiedKey,
    onSelectStruct,
    onClearFocusField,
    onChangeAbi,
    onCopyInline,
    onOpenContextMenu,
  }) => {
    const [hoverFieldKey, setHoverFieldKey] = useState<string | null>(null);

    const activeStruct =
      structLayouts.find((s) => s.name === selectedStructName) ?? structLayouts[0];
    if (!activeStruct) return null;

    const abiPreset =
      activeAbi.pack === 1
        ? "packed1"
        : activeAbi.pointerBits === 64
        ? "x64"
        : "arm32";

    const structNameSet = new Set(structLayouts.map((s) => s.name));
    const resolveNestedStruct = (typeName: string): string | null => {
      const clean = typeName
        .replace(/\b(const|volatile|struct|union)\b/g, "")
        .replace(/[*[\]\d\s]/g, "")
        .trim();
      return clean && clean !== activeStruct.name && structNameSet.has(clean) ? clean : null;
    };

    const shortSource = structSourceLabel
      ? structSourceLabel.split("/").pop() || structSourceLabel
      : "";
    const focusedFieldName =
      !clearedFocusField && focusedStructTarget?.structName === activeStruct.name
        ? focusedStructTarget.fieldName ?? null
        : null;

    const rowBytes = activeAbi.pointerBits === 64 ? 8 : 4;
    let colorIdx = 0;
    const fieldColorMap = new Map<string, number>();
    for (const f of activeStruct.fields) {
      if (!f.isPadding) {
        fieldColorMap.set(`${f.offset}:${f.name}`, colorIdx++);
      }
    }
    const gridRows = buildStructGridRows(activeStruct, rowBytes, fieldColorMap);
    const hoveredCols = new Set<number>();
    if (hoverFieldKey) {
      for (const r of gridRows) {
        for (const seg of r.segments) {
          if (seg.fieldKey === hoverFieldKey) {
            for (let c = seg.startCol; c < seg.startCol + seg.span; c++) {
              hoveredCols.add(c);
            }
          }
        }
      }
    }

    return (
      <div className="emde-prop-group" data-testid="struct-layout-card">
        <div className="emde-prop-section no-top">
          <div className="emde-struct-toolbar">
            <span className="emde-struct-source-tag" title={structSourceLabel || undefined}>
              {shortSource}
            </span>
            <div className="emde-abi-switch">
              <button
                type="button"
                className={`emde-abi-btn ${abiPreset === "arm32" ? "active" : ""}`}
                onClick={() => onChangeAbi({ pointerBits: 32, endian: "little", pack: null })}
              >
                32b
              </button>
              <button
                type="button"
                className={`emde-abi-btn ${abiPreset === "x64" ? "active" : ""}`}
                onClick={() => onChangeAbi({ pointerBits: 64, endian: "little", pack: null })}
              >
                64b
              </button>
              <button
                type="button"
                className={`emde-abi-btn ${abiPreset === "packed1" ? "active" : ""}`}
                onClick={() => onChangeAbi({ pointerBits: 32, endian: "little", pack: 1 })}
              >
                pack(1)
              </button>
            </div>
          </div>

          {structLayouts.length > 1 && (
            <div className="emde-struct-switcher" data-testid="struct-switcher" role="tablist">
              {structLayouts.map((s) => {
                const isCur = s.name === activeStruct.name;
                return (
                  <button
                    key={s.name}
                    type="button"
                    role="tab"
                    aria-selected={isCur}
                    className={`emde-struct-pill ${isCur ? "active" : ""}`}
                    onClick={() => onSelectStruct(s.name)}
                  >
                    <span className="emde-struct-pill-name">{s.name}</span>
                    <span className="emde-struct-pill-sz">{s.totalSize}B</span>
                  </button>
                );
              })}
            </div>
          )}

          <div key={activeStruct.name} className="emde-struct-card">
            <div className="emde-struct-head">
              <span className="emde-struct-name">{activeStruct.name}</span>
              <span className="emde-struct-size" data-testid={`struct-size-${activeStruct.name}`}>
                {activeStruct.totalSize} B
                {activeStruct.paddingBytes > 0 ? ` · 填充 ${activeStruct.paddingBytes}B` : ""}
              </span>
            </div>

            <div className={`emde-struct-diagram ${hoverFieldKey ? "has-hover" : ""}`}>
              <div className="emde-struct-ruler">
                <span className="emde-struct-addr-spacer" />
                <div
                  className="emde-struct-ruler-cols"
                  style={{ gridTemplateColumns: `repeat(${rowBytes}, minmax(0, 1fr))` }}
                >
                  {Array.from({ length: rowBytes }, (_, ci) => (
                    <span
                      key={ci}
                      className={`emde-struct-col-tick ${hoveredCols.has(ci) ? "is-col-hover" : ""}`}
                    >
                      +{ci}
                    </span>
                  ))}
                </div>
              </div>

              <div className="emde-struct-rows-grid">
                {gridRows.map((row) => {
                  const rowHasHover = Boolean(
                    hoverFieldKey && row.segments.some((s) => s.fieldKey === hoverFieldKey)
                  );
                  return (
                    <div
                      key={row.rowOffset}
                      className={`emde-struct-mem-row ${rowHasHover ? "is-row-hover" : ""}`}
                    >
                      <span className="emde-struct-row-addr">
                        +0x{row.rowOffset.toString(16).toUpperCase().padStart(2, "0")}
                      </span>
                      <div
                        className="emde-struct-grid"
                        style={{
                          gridTemplateColumns: `repeat(${rowBytes}, minmax(0, 1fr))`,
                        }}
                      >
                        {row.segments.map((seg, si) => {
                          const f = seg.field;
                          const fk = seg.fieldKey;
                          const toneCls = f.isPadding
                            ? "is-pad"
                            : `struct-tone-${seg.colorIdx % 6}`;
                          const offHex = `+0x${f.offset
                            .toString(16)
                            .toUpperCase()
                            .padStart(2, "0")}`;
                          const isHovered = hoverFieldKey === fk;
                          const isCopied = copiedKey === fk;
                          const isFocused = Boolean(
                            focusedFieldName && f.name === focusedFieldName
                          );
                          const contCls = `${!seg.isFirstSeg ? "cont-left" : ""} ${
                            !seg.isLastSeg ? "cont-right" : ""
                          }`;
                          const labelText = f.isPadding
                            ? seg.span >= 2
                              ? `pad ${f.size}B`
                              : "pad"
                            : seg.isFirstSeg
                            ? f.name
                            : `↳ ${f.name}`;
                          const tip = f.isPadding
                            ? `${f.name} · ${offHex} (${f.size}B)`
                            : `${offHex} ${f.name} (${f.typeName}, ${f.size}B)`;

                          if (f.isPadding) {
                            return (
                              <div
                                key={`${fk}-${si}`}
                                className={`emde-struct-byte ${toneCls} ${contCls} ${
                                  isHovered ? "is-hover" : ""
                                }`}
                                style={{
                                  gridColumn: `${seg.startCol + 1} / span ${seg.span}`,
                                }}
                                title={tip}
                                onMouseEnter={() => setHoverFieldKey(fk)}
                                onMouseLeave={() => setHoverFieldKey(null)}
                              >
                                <span className="emde-struct-seg-name">{labelText}</span>
                              </div>
                            );
                          }

                          return (
                            <button
                              key={`${fk}-${si}`}
                              type="button"
                              className={`emde-struct-byte span-${Math.min(seg.span, 4)} ${toneCls} ${contCls} ${
                                isHovered ? "is-hover" : ""
                              } ${isCopied ? "is-copied" : ""} ${isFocused ? "is-focused-field" : ""}`}
                              style={{
                                gridColumn: `${seg.startCol + 1} / span ${seg.span}`,
                              }}
                              title={tip}
                              onClick={() => {
                                if (focusedFieldName && f.name !== focusedFieldName) {
                                  onClearFocusField();
                                }
                                onCopyInline(
                                  fk,
                                  `${offHex} ${f.name} (${f.typeName}, ${f.size}B)`
                                );
                              }}
                              onContextMenu={(ev) => {
                                if (!onOpenContextMenu) return;
                                ev.preventDefault();
                                ev.stopPropagation();
                                const nested = resolveNestedStruct(f.typeName);
                                onOpenContextMenu(
                                  ev.clientX,
                                  ev.clientY,
                                  buildStructFieldMenu({
                                    fieldName: f.name,
                                    structName: activeStruct.name,
                                    nestedStruct: nested,
                                    onCopyFieldInfo: () =>
                                      onCopyInline(
                                        fk,
                                        `${offHex} ${f.name} (${f.typeName}, ${f.size}B)`
                                      ),
                                    onCopyFieldName: () => writeClipboardSafe(f.name),
                                    onCopyStructName: () => writeClipboardSafe(activeStruct.name),
                                    onEnterNested: nested
                                      ? () => onSelectStruct(nested)
                                      : undefined,
                                  })
                                );
                              }}
                              onMouseEnter={() => setHoverFieldKey(fk)}
                              onMouseLeave={() => setHoverFieldKey(null)}
                            >
                              <span className="emde-struct-seg-name">{labelText}</span>
                              {seg.span >= 2 && seg.isFirstSeg && (
                                <span className="emde-struct-seg-size">
                                  {isCopied ? <Check size={11.5} /> : `${f.size}B`}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className={`emde-struct-fields ${hoverFieldKey ? "has-hover" : ""}`}>
              {activeStruct.fields.map((f, idx) => {
                const fk = `${activeStruct.name}:${f.offset}:${f.name}`;
                const cIdx = fieldColorMap.get(`${f.offset}:${f.name}`) ?? 0;
                const toneCls = f.isPadding ? "is-pad" : `struct-tone-${cIdx % 6}`;
                const offHex = `+0x${f.offset.toString(16).toUpperCase().padStart(2, "0")}`;
                const isCopied = copiedKey === fk;
                const isFocused = Boolean(focusedFieldName && f.name === focusedFieldName);
                const nestedTarget = f.isPadding ? null : resolveNestedStruct(f.typeName);
                const inner = (
                  <>
                    <span className="emde-struct-dot" />
                    <span className="emde-struct-off">{offHex}</span>
                    <span className="emde-struct-fname">{f.name}</span>
                    <span className="emde-struct-ftype">
                      {isCopied ? (
                        <Check size={12.5} />
                      ) : f.isPadding ? (
                        `${f.size}B`
                      ) : nestedTarget ? (
                        <>
                          <span
                            role="button"
                            tabIndex={0}
                            className="emde-struct-nested-link"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              onSelectStruct(nestedTarget);
                            }}
                            onKeyDown={(ev) => {
                              if (ev.key === "Enter" || ev.key === " ") {
                                ev.preventDefault();
                                ev.stopPropagation();
                                onSelectStruct(nestedTarget);
                              }
                            }}
                          >
                            {f.typeName} ›
                          </span>
                          <span> · {f.size}B</span>
                        </>
                      ) : (
                        `${f.typeName} · ${f.size}B`
                      )}
                    </span>
                  </>
                );
                if (f.isPadding) {
                  return (
                    <div
                      key={`${fk}-${idx}`}
                      className={`emde-struct-row ${toneCls} ${
                        hoverFieldKey === fk ? "is-hover" : ""
                      }`}
                      onMouseEnter={() => setHoverFieldKey(fk)}
                      onMouseLeave={() => setHoverFieldKey(null)}
                    >
                      {inner}
                    </div>
                  );
                }
                return (
                  <button
                    key={`${fk}-${idx}`}
                    type="button"
                    className={`emde-struct-row ${toneCls} ${
                      hoverFieldKey === fk ? "is-hover" : ""
                    } ${isCopied ? "is-copied" : ""} ${isFocused ? "is-focused-field" : ""}`}
                    onClick={() => {
                      if (focusedFieldName && f.name !== focusedFieldName) {
                        onClearFocusField();
                      }
                      onCopyInline(fk, `${offHex} ${f.name} (${f.typeName}, ${f.size}B)`);
                    }}
                    onContextMenu={(ev) => {
                      if (!onOpenContextMenu) return;
                      ev.preventDefault();
                      ev.stopPropagation();
                      onOpenContextMenu(
                        ev.clientX,
                        ev.clientY,
                        buildStructFieldMenu({
                          fieldName: f.name,
                          structName: activeStruct.name,
                          nestedStruct: nestedTarget,
                          onCopyFieldInfo: () =>
                            onCopyInline(fk, `${offHex} ${f.name} (${f.typeName}, ${f.size}B)`),
                          onCopyFieldName: () => writeClipboardSafe(f.name),
                          onCopyStructName: () => writeClipboardSafe(activeStruct.name),
                          onEnterNested: nestedTarget
                            ? () => onSelectStruct(nestedTarget)
                            : undefined,
                        })
                      );
                    }}
                    onMouseEnter={() => setHoverFieldKey(fk)}
                    onMouseLeave={() => setHoverFieldKey(null)}
                  >
                    {inner}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  }
);
