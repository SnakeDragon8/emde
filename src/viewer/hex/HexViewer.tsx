import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, SlidersHorizontal, XCircle } from "lucide-react";
import type {
  EndiannessMode,
  HexAnalysisResult,
  HexFieldNode,
  ThemeMode,
  VerifyResult,
} from "@/types/emde";
import {
  HexMatrixCanvas,
  type HexAnchorRect,
  type HexCanvasInspectPayload,
} from "./HexMatrixCanvas";

export type HexInspectTarget =
  | {
      kind: "field";
      field: HexFieldNode;
    }
  | {
      kind: "bytes";
      offset: number;
      bytes: Uint8Array;
      endian: EndiannessMode;
      ownerField: HexFieldNode | null;
    };

export interface HexViewerProps {
  analysis: HexAnalysisResult;
  theme: ThemeMode;
  clearSelectionTick?: number;
  fetchSlice?: (offset: number, length: number) => Promise<Uint8Array>;
  onSelectBytes?: (offset: number, length: number, bytes: Uint8Array) => void;
  onClearSelection?: () => void;
  onSelectField?: (field: HexFieldNode) => void;
  onOpenInspector?: () => void;
  onClickInspect?: (
    target: HexInspectTarget,
    anchorRect: HexAnchorRect,
    ev: React.MouseEvent,
    anchorEl?: HTMLElement | null,
    getAnchorRect?: () => HexAnchorRect | null
  ) => void;
  onHoverInspect?: (
    target: HexInspectTarget | null,
    anchorRect: HexAnchorRect | null,
    ev: React.MouseEvent,
    anchorEl?: HTMLElement | null
  ) => void;
  onLeaveInspect?: (ev: React.MouseEvent) => void;
}

function formatByteCount(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

/**
 * Formats byte/bit offset in closed hardware bracket notation:
 * - Single byte: `[0]`
 * - Multi-byte (low..high matching physical byte order): `[0:1]`
 * - Single bit: `[7]`
 * - Multi-bit (MSB:LSB): `[3:0]`
 */
export function formatClosedOffset(node: HexFieldNode): string {
  if (node.bitOffset !== null && node.bitOffset !== undefined && node.bitWidth) {
    return node.bitWidth === 1
      ? `[${node.bitOffset}]`
      : `[${node.bitOffset + node.bitWidth - 1}:${node.bitOffset}]`;
  }
  if (node.byteEnd > node.byteStart + 1) {
    return `[${node.byteStart}:${node.byteEnd - 1}]`;
  }
  return `[${node.byteStart}]`;
}

interface ByteTokenEntry {
  offset: number;
  value: number;
  hex: string;
}

function extractVisibleBytes(
  bytes: Uint8Array | null,
  start: number,
  end: number
): { items: ByteTokenEntry[]; truncated: boolean; fullHex?: string } {
  if (!bytes || end <= start) return { items: [], truncated: false };
  const clampedEnd = Math.min(bytes.length, end);
  if (clampedEnd <= start) return { items: [], truncated: false };
  const len = clampedEnd - start;
  const maxShown = len > 8 ? 6 : len;
  const items: ByteTokenEntry[] = [];
  for (let i = 0; i < maxShown; i++) {
    const val = bytes[start + i];
    items.push({
      offset: start + i,
      value: val,
      hex: val.toString(16).toUpperCase().padStart(2, "0"),
    });
  }
  if (len > 8) {
    const fullParts: string[] = [];
    for (let i = 0; i < Math.min(len, 64); i++) {
      fullParts.push(bytes[start + i].toString(16).toUpperCase().padStart(2, "0"));
    }
    return {
      items,
      truncated: true,
      fullHex: fullParts.join(" ") + (len > 64 ? " …" : ""),
    };
  }
  return { items, truncated: false };
}

function formatBitfieldRawBits(node: HexFieldNode, bytes: Uint8Array | null): string {
  const width = node.bitWidth ?? 1;
  if (node.rawInt !== null && node.rawInt !== undefined) {
    const mask = (1n << BigInt(Math.min(width, 53))) - 1n;
    const raw = BigInt(Math.trunc(node.rawInt)) & mask;
    return raw.toString(2).padStart(width, "0");
  }
  if (bytes && node.byteStart < bytes.length && node.bitOffset !== null && node.bitOffset !== undefined) {
    const b = bytes[node.byteStart];
    const v = (b >>> node.bitOffset) & ((1 << width) - 1);
    return v.toString(2).padStart(width, "0");
  }
  return "—";
}

function isInspectableNumericField(node: HexFieldNode): boolean {
  return (
    node.kind === "scalar" ||
    node.kind === "bitfield" ||
    node.kind === "float" ||
    node.kind === "fixedPoint"
  );
}

function elementToRect(el: HTMLElement): HexAnchorRect {
  const r = el.getBoundingClientRect();
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
}

const VerifyBadge: React.FC<{ v: VerifyResult }> = ({ v }) => {
  const cls =
    v.status === "pass"
      ? "is-pass"
      : v.status === "fail"
        ? "is-fail"
        : v.status === "error"
          ? "is-warn"
          : "is-info";
  return (
    <span
      className={`emde-hex-verify-badge ${cls}`}
      title={v.message || `${v.algorithm} [${v.rangeStart}:${Math.max(v.rangeStart, v.rangeEnd - 1)}]`}
    >
      {v.status === "pass" && <CheckCircle2 size={12.5} />}
      {v.status === "fail" && <XCircle size={12.5} />}
      {v.status === "error" && <AlertTriangle size={12.5} />}
      <span className="emde-hex-verify-algo">{v.algorithm.toUpperCase()}</span>
      <span className="emde-hex-verify-val">
        {v.status === "pass"
          ? v.computedHex
          : v.status === "fail"
            ? `${v.computedHex} ≠ ${v.expectedHex ?? "?"}`
            : v.status === "computedOnly"
              ? v.computedHex
              : v.message || "校验错误"}
      </span>
    </span>
  );
};

interface FrameSegmentCardProps {
  node: HexFieldNode;
  bytes: Uint8Array | null;
  isActive: boolean;
  isHover: boolean;
  activeByteOffset: number | null;
  hoveredByteOffset: number | null;
  onClickField: (node: HexFieldNode, el: HTMLElement, ev: React.MouseEvent) => void;
  onHoverField: (node: HexFieldNode | null, el?: HTMLElement, ev?: React.MouseEvent) => void;
  onClickByte: (
    ownerField: HexFieldNode,
    offset: number,
    value: number,
    el: HTMLElement,
    ev: React.MouseEvent
  ) => void;
  onHoverByte: (
    ownerField: HexFieldNode,
    offset: number,
    value: number,
    el: HTMLElement,
    ev: React.MouseEvent
  ) => void;
  onLeaveByte: () => void;
  onLeave: (ev: React.MouseEvent) => void;
}

const FrameSegmentCard: React.FC<FrameSegmentCardProps> = ({
  node,
  bytes,
  isActive,
  isHover,
  activeByteOffset,
  hoveredByteOffset,
  onClickField,
  onHoverField,
  onClickByte,
  onHoverByte,
  onLeaveByte,
  onLeave,
}) => {
  const byteLen = Math.max(1, node.byteEnd - node.byteStart);
  const { items: byteItems, truncated, fullHex } = extractVisibleBytes(
    bytes,
    node.byteStart,
    node.byteEnd
  );
  const offsetText = formatClosedOffset(node);
  const isWide = byteLen >= 4 || byteItems.length > 3;
  const hasInteractiveBytes = byteLen > 1 && byteItems.length > 1;

  const hasChildByteHover =
    hasInteractiveBytes &&
    hoveredByteOffset !== null &&
    hoveredByteOffset >= node.byteStart &&
    hoveredByteOffset < node.byteEnd;
  const hasChildByteActive =
    hasInteractiveBytes &&
    activeByteOffset !== null &&
    activeByteOffset >= node.byteStart &&
    activeByteOffset < node.byteEnd;

  return (
    <div
      role="button"
      tabIndex={0}
      className={`emde-hex-seg${isWide ? " is-wide" : ""}${isActive ? " is-active" : ""}${isHover && !hasChildByteHover ? " is-hover" : ""}${hasChildByteHover ? " has-byte-hover" : ""}${hasChildByteActive ? " has-byte-active" : ""}${node.kind === "padding" ? " is-padding" : ""}${node.truncated ? " is-truncated" : ""}`}
      data-field-id={node.id}
      title={fullHex || `${node.name} (${node.typeLabel}) ${offsetText}`}
      onClick={(e) => onClickField(node, e.currentTarget, e)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClickField(node, e.currentTarget, e as unknown as React.MouseEvent);
        }
      }}
      onMouseMove={(e) => {
        const target = e.target as HTMLElement | null;
        if (hasInteractiveBytes && target?.closest(".emde-hex-byte.is-interactive")) return;
        onHoverField(node, e.currentTarget, e);
      }}
      onMouseLeave={(e) => {
        onHoverField(null);
        onLeave(e);
      }}
    >
      <span className="emde-hex-seg-name">{node.name}</span>
      <span className={`emde-hex-seg-bytes${hasInteractiveBytes ? " has-interactive" : ""}`}>
        {byteItems.length === 0 ? (
          <span className="emde-hex-byte-empty">{bytes ? "··" : "—"}</span>
        ) : (
          <>
            {byteItems.map((b, idx) => {
              const isByteHover = hasInteractiveBytes && hoveredByteOffset === b.offset;
              const isByteActive = hasInteractiveBytes && activeByteOffset === b.offset;
              return (
                <React.Fragment key={b.offset}>
                  {idx > 0 && <span className="emde-hex-byte-sep">{" "}</span>}
                  <span
                    data-byte-offset={b.offset}
                    className={`emde-hex-byte${hasInteractiveBytes ? " is-interactive" : ""}${isByteHover ? " is-byte-hover" : ""}${isByteActive ? " is-byte-active" : ""}`}
                    title={hasInteractiveBytes ? `${node.name} [${b.offset}] = 0x${b.hex}` : undefined}
                    onClick={
                      hasInteractiveBytes
                        ? (e) => {
                            e.stopPropagation();
                            onClickByte(node, b.offset, b.value, e.currentTarget, e);
                          }
                        : undefined
                    }
                    onMouseEnter={
                      hasInteractiveBytes
                        ? (e) => {
                            e.stopPropagation();
                            onHoverByte(node, b.offset, b.value, e.currentTarget, e);
                          }
                        : undefined
                    }
                    onMouseMove={
                      hasInteractiveBytes
                        ? (e) => {
                            e.stopPropagation();
                            onHoverByte(node, b.offset, b.value, e.currentTarget, e);
                          }
                        : undefined
                    }
                    onMouseLeave={hasInteractiveBytes ? () => onLeaveByte() : undefined}
                  >
                    {b.hex}
                  </span>
                </React.Fragment>
              );
            })}
            {truncated && <span className="emde-hex-byte-ellipsis">…</span>}
          </>
        )}
      </span>
      <span className="emde-hex-seg-foot">
        <span className="emde-hex-seg-type">{node.typeLabel}</span>
        <span className="emde-hex-seg-off">{offsetText}</span>
      </span>
    </div>
  );
};

interface BitfieldSubStripProps {
  parent: HexFieldNode;
  bytes: Uint8Array | null;
  activeFieldId: string | null;
  hoveredFieldId: string | null;
  onClick: (node: HexFieldNode, el: HTMLElement, ev: React.MouseEvent) => void;
  onHover: (node: HexFieldNode | null, el?: HTMLElement, ev?: React.MouseEvent) => void;
  onLeave: (ev: React.MouseEvent) => void;
}

const BitfieldSubStrip: React.FC<BitfieldSubStripProps> = ({
  parent,
  bytes,
  activeFieldId,
  hoveredFieldId,
  onClick,
  onHover,
  onLeave,
}) => {
  const parentOff = formatClosedOffset(parent);
  return (
    <div className="emde-hex-bf-row" data-parent-id={parent.id}>
      <span className="emde-hex-bf-parent">
        {parent.name} <span className="emde-hex-bf-parent-off">{parentOff}</span>
      </span>
      <div className="emde-hex-bf-list">
        {parent.children.map((bf) => {
          const isActive = activeFieldId === bf.id;
          const isHover = hoveredFieldId === bf.id;
          const off = formatClosedOffset(bf);
          const bits = formatBitfieldRawBits(bf, bytes);
          return (
            <button
              key={bf.id}
              type="button"
              className={`emde-hex-bf-chip${isActive ? " is-active" : ""}${isHover ? " is-hover" : ""}`}
              data-field-id={bf.id}
              title={`${bf.name} (${bf.typeLabel}) ${off}`}
              onClick={(e) => onClick(bf, e.currentTarget, e)}
              onMouseEnter={(e) => onHover(bf, e.currentTarget, e)}
              onMouseMove={(e) => onHover(bf, e.currentTarget, e)}
              onMouseLeave={(e) => {
                onHover(null);
                onLeave(e);
              }}
            >
              <span className="emde-hex-bf-name">{bf.name}</span>
              <span className="emde-hex-bf-bits">{bits}</span>
              <span className="emde-hex-bf-off">{off}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

export const HexViewer: React.FC<HexViewerProps> = ({
  analysis,
  theme,
  clearSelectionTick = 0,
  fetchSlice,
  onSelectBytes,
  onClearSelection,
  onSelectField,
  onOpenInspector,
  onClickInspect,
  onHoverInspect,
  onLeaveInspect,
}) => {
  const inlineU8 = useMemo(
    () => (analysis.inlineBytes ? new Uint8Array(analysis.inlineBytes) : null),
    [analysis.inlineBytes]
  );

  // Lazy byte slice fallback when a structured frame references an external binary file
  const [fetchedFrameBytes, setFetchedFrameBytes] = useState<Uint8Array | null>(null);
  const hasFields = analysis.fields.length > 0;
  useEffect(() => {
    if (!hasFields || inlineU8 || !fetchSlice || analysis.totalBytes === 0) {
      setFetchedFrameBytes(null);
      return;
    }
    let cancelled = false;
    const cap = Math.min(analysis.totalBytes, 4096);
    void fetchSlice(analysis.fileOffset, cap)
      .then((buf) => {
        if (!cancelled) setFetchedFrameBytes(buf);
      })
      .catch(() => {
        if (!cancelled) setFetchedFrameBytes(null);
      });
    return () => {
      cancelled = true;
    };
  }, [hasFields, inlineU8, fetchSlice, analysis.fileOffset, analysis.totalBytes]);

  const frameBytes = inlineU8 ?? fetchedFrameBytes;

  const viewerRef = useRef<HTMLDivElement | null>(null);
  const [viewMode, setViewMode] = useState<"fields" | "dump">("fields");
  const [selectedStart, setSelectedStart] = useState<number | null>(null);
  const [selectedEnd, setSelectedEnd] = useState<number | null>(null);
  const [activeFieldId, setActiveFieldId] = useState<string | null>(null);
  const [activeByteOffset, setActiveByteOffset] = useState<number | null>(null);
  const [hoveredFieldId, setHoveredFieldId] = useState<string | null>(null);
  const [hoveredByteOffset, setHoveredByteOffset] = useState<number | null>(null);
  const [dumpScrollToByte, setDumpScrollToByte] = useState<number | null>(null);

  // Automatically default to fields when structured fields appear (e.g. after binding a struct)
  const prevHasFieldsRef = useRef(hasFields);
  useEffect(() => {
    if (!prevHasFieldsRef.current && hasFields) {
      setViewMode("fields");
    }
    prevHasFieldsRef.current = hasFields;
  }, [hasFields]);

  const effectiveMode: "fields" | "dump" = hasFields ? viewMode : "dump";

  const clearSelection = useCallback(() => {
    setSelectedStart(null);
    setSelectedEnd(null);
    setActiveFieldId(null);
    setActiveByteOffset(null);
    onClearSelection?.();
  }, [onClearSelection]);

  useEffect(() => {
    if (clearSelectionTick > 0) {
      setSelectedStart(null);
      setSelectedEnd(null);
      setActiveFieldId(null);
      setActiveByteOffset(null);
    }
  }, [clearSelectionTick]);

  // Clicking anywhere outside this Hex block (other than the right sidebar or a floating popover)
  // immediately clears the active field/byte highlight so stray highlights never linger.
  useEffect(() => {
    if (activeFieldId === null && activeByteOffset === null && selectedStart === null) return;
    const onDocMouseDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (viewerRef.current?.contains(target)) return;
      if (target.closest(".emde-right-inspector, .emde-code-popover")) return;
      clearSelection();
    };
    document.addEventListener("mousedown", onDocMouseDown, true);
    return () => document.removeEventListener("mousedown", onDocMouseDown, true);
  }, [activeFieldId, activeByteOffset, selectedStart, clearSelection]);

  // Lookup maps for bitfield parent hover sync & Dump->Fields selection sync
  const { childToParentId, fieldById, leafFields } = useMemo(() => {
    const childMap = new Map<string, string>();
    const idMap = new Map<string, HexFieldNode>();
    const leaves: HexFieldNode[] = [];
    const walk = (nodes: HexFieldNode[]) => {
      for (const n of nodes) {
        idMap.set(n.id, n);
        if (n.kind === "group") {
          walk(n.children);
        } else {
          leaves.push(n);
          for (const ch of n.children) {
            idMap.set(ch.id, ch);
            childMap.set(ch.id, n.id);
          }
        }
      }
    };
    walk(analysis.fields);
    return { childToParentId: childMap, fieldById: idMap, leafFields: leaves };
  }, [analysis.fields]);

  const effectiveHoveredParentId = hoveredFieldId ? childToParentId.get(hoveredFieldId) ?? null : null;

  const syncFieldSelectionFromByteRange = useCallback(
    (start: number, end: number) => {
      const exactField = leafFields.find((f) => f.byteStart === start && f.byteEnd === end);
      if (exactField) {
        setActiveFieldId(exactField.id);
        setActiveByteOffset(null);
        return;
      }
      if (end === start + 1) {
        setActiveFieldId(null);
        setActiveByteOffset(start);
        return;
      }
      setActiveFieldId(null);
      setActiveByteOffset(null);
    },
    [leafFields]
  );

  const handleSelectRawRange = useCallback(
    (start: number, end: number, slice: Uint8Array) => {
      setSelectedStart(start);
      setSelectedEnd(end);
      syncFieldSelectionFromByteRange(start, end);
      onSelectBytes?.(start, end - start, slice);
    },
    [onSelectBytes, syncFieldSelectionFromByteRange]
  );

  const handleClickSegment = useCallback(
    (field: HexFieldNode, anchorEl: HTMLElement, ev: React.MouseEvent) => {
      const isModifierAction =
        ev.ctrlKey ||
        ev.metaKey ||
        (typeof document !== "undefined" &&
          document.documentElement.classList.contains("emde-ctrl-locked"));
      if (activeFieldId === field.id && !isModifierAction) {
        clearSelection();
        return;
      }
      setActiveFieldId(field.id);
      setActiveByteOffset(null);
      if (field.byteEnd > field.byteStart) {
        setSelectedStart(field.byteStart);
        setSelectedEnd(field.byteEnd);
        if (frameBytes) {
          const slice = frameBytes.slice(
            field.byteStart,
            Math.min(field.byteEnd, field.byteStart + 8)
          );
          onSelectBytes?.(field.byteStart, field.byteEnd - field.byteStart, slice);
        } else {
          onSelectBytes?.(field.byteStart, field.byteEnd - field.byteStart, new Uint8Array(0));
        }
      }
      onSelectField?.(field);
      if (isInspectableNumericField(field)) {
        onClickInspect?.({ kind: "field", field }, elementToRect(anchorEl), ev, anchorEl);
      }
    },
    [activeFieldId, clearSelection, frameBytes, onClickInspect, onSelectBytes, onSelectField]
  );

  const handleHoverSegment = useCallback(
    (field: HexFieldNode | null, anchorEl?: HTMLElement, ev?: React.MouseEvent) => {
      setHoveredFieldId(field?.id ?? null);
      if (field !== null) {
        setHoveredByteOffset(null);
      }
      if (!ev) return;
      if (field && anchorEl && isInspectableNumericField(field)) {
        onHoverInspect?.({ kind: "field", field }, elementToRect(anchorEl), ev, anchorEl);
      } else {
        onHoverInspect?.(null, null, ev, null);
      }
    },
    [onHoverInspect]
  );

  const handleClickByte = useCallback(
    (
      ownerField: HexFieldNode | null,
      offset: number,
      value: number,
      anchorEl: HTMLElement,
      ev: React.MouseEvent
    ) => {
      const isModifierAction =
        ev.ctrlKey ||
        ev.metaKey ||
        (typeof document !== "undefined" &&
          document.documentElement.classList.contains("emde-ctrl-locked"));
      if (activeByteOffset === offset && !isModifierAction) {
        clearSelection();
        return;
      }
      const slice = new Uint8Array([value]);
      setActiveFieldId(null);
      setActiveByteOffset(offset);
      setSelectedStart(offset);
      setSelectedEnd(offset + 1);
      onSelectBytes?.(offset, 1, slice);
      onClickInspect?.(
        {
          kind: "bytes",
          offset,
          bytes: slice,
          endian: analysis.endian,
          ownerField,
        },
        elementToRect(anchorEl),
        ev,
        anchorEl
      );
    },
    [activeByteOffset, analysis.endian, clearSelection, onClickInspect, onSelectBytes]
  );

  const handleHoverByte = useCallback(
    (
      ownerField: HexFieldNode | null,
      offset: number,
      value: number,
      anchorEl: HTMLElement,
      ev: React.MouseEvent
    ) => {
      setHoveredFieldId(null);
      setHoveredByteOffset(offset);
      onHoverInspect?.(
        {
          kind: "bytes",
          offset,
          bytes: new Uint8Array([value]),
          endian: analysis.endian,
          ownerField,
        },
        elementToRect(anchorEl),
        ev,
        anchorEl
      );
    },
    [analysis.endian, onHoverInspect]
  );

  const handleLeaveByte = useCallback(() => {
    setHoveredByteOffset(null);
  }, []);

  const handleLeaveInspect = useCallback(
    (ev: React.MouseEvent) => {
      setHoveredByteOffset(null);
      setHoveredFieldId(null);
      onLeaveInspect?.(ev);
    },
    [onLeaveInspect]
  );

  const handleCanvasHoverInspect = useCallback(
    (
      payload: HexCanvasInspectPayload | null,
      rect: HexAnchorRect | null,
      ev: React.MouseEvent<HTMLCanvasElement>
    ) => {
      if (!payload || !rect) {
        onHoverInspect?.(null, null, ev, null);
        return;
      }
      const ownerField = payload.ownerFieldId ? fieldById.get(payload.ownerFieldId) ?? null : null;
      onHoverInspect?.(
        {
          kind: "bytes",
          offset: payload.offset,
          bytes: payload.bytes,
          endian: analysis.endian,
          ownerField,
        },
        rect,
        ev,
        ev.currentTarget
      );
    },
    [analysis.endian, fieldById, onHoverInspect]
  );

  const handleCanvasClickInspect = useCallback(
    (
      payload: HexCanvasInspectPayload,
      rect: HexAnchorRect,
      ev: React.MouseEvent<HTMLCanvasElement>,
      getAnchorRect: () => HexAnchorRect | null
    ) => {
      const ownerField = payload.ownerFieldId ? fieldById.get(payload.ownerFieldId) ?? null : null;
      onClickInspect?.(
        {
          kind: "bytes",
          offset: payload.offset,
          bytes: payload.bytes,
          endian: analysis.endian,
          ownerField,
        },
        rect,
        ev,
        ev.currentTarget,
        getAnchorRect
      );
    },
    [analysis.endian, fieldById, onClickInspect]
  );

  // Partition top-level fields cleanly: nested groups (e.g. TLV items) vs flat protocol segments
  const renderFieldList = (nodes: HexFieldNode[]) => {
    const bitfieldParents = nodes.filter((n) => n.kind !== "group" && n.children.length > 0);
    const hasGroups = nodes.some((n) => n.kind === "group");

    if (hasGroups) {
      return (
        <div className="emde-hex-groups">
          {nodes.map((node) => {
            if (node.kind === "group") {
              const off = formatClosedOffset(node);
              return (
                <div key={node.id} className="emde-hex-group">
                  <div className="emde-hex-group-head">
                    <span className="emde-hex-group-name">{node.name}</span>
                    <span className="emde-hex-group-off">{off}</span>
                  </div>
                  {renderFieldList(node.children)}
                </div>
              );
            }
            return (
              <div key={node.id} className="emde-hex-frame-strip">
                <FrameSegmentCard
                  node={node}
                  bytes={frameBytes}
                  isActive={activeFieldId === node.id}
                  isHover={hoveredFieldId === node.id || effectiveHoveredParentId === node.id}
                  activeByteOffset={activeByteOffset}
                  hoveredByteOffset={hoveredByteOffset}
                  onClickField={handleClickSegment}
                  onHoverField={handleHoverSegment}
                  onClickByte={handleClickByte}
                  onHoverByte={handleHoverByte}
                  onLeaveByte={handleLeaveByte}
                  onLeave={handleLeaveInspect}
                />
              </div>
            );
          })}
        </div>
      );
    }

    return (
      <>
        <div className="emde-hex-frame-strip">
          {nodes.map((node) => (
            <FrameSegmentCard
              key={node.id}
              node={node}
              bytes={frameBytes}
              isActive={activeFieldId === node.id}
              isHover={hoveredFieldId === node.id || effectiveHoveredParentId === node.id}
              activeByteOffset={activeByteOffset}
              hoveredByteOffset={hoveredByteOffset}
              onClickField={handleClickSegment}
              onHoverField={handleHoverSegment}
              onClickByte={handleClickByte}
              onHoverByte={handleHoverByte}
              onLeaveByte={handleLeaveByte}
              onLeave={handleLeaveInspect}
            />
          ))}
        </div>
        {bitfieldParents.length > 0 && (
          <div className="emde-hex-bf-section">
            {bitfieldParents.map((parent) => (
              <BitfieldSubStrip
                key={`bf-${parent.id}`}
                parent={parent}
                bytes={frameBytes}
                activeFieldId={activeFieldId}
                hoveredFieldId={hoveredFieldId}
                onClick={handleClickSegment}
                onHover={handleHoverSegment}
                onLeave={handleLeaveInspect}
              />
            ))}
          </div>
        )}
      </>
    );
  };

  // Detect unparsed trailing bytes beyond the last top-level field so no payload byte is hidden
  const trailingRange = useMemo(() => {
    if (!hasFields || analysis.totalBytes === 0) return null;
    let maxEnd = 0;
    for (const f of analysis.fields) {
      if (f.byteEnd > maxEnd) maxEnd = f.byteEnd;
    }
    return maxEnd < analysis.totalBytes ? { start: maxEnd, end: analysis.totalBytes } : null;
  }, [hasFields, analysis.fields, analysis.totalBytes]);

  const trailingBytes = useMemo(
    () =>
      trailingRange
        ? extractVisibleBytes(frameBytes, trailingRange.start, trailingRange.end)
        : null,
    [frameBytes, trailingRange]
  );

  return (
    <div
      ref={viewerRef}
      className="emde-hex-viewer"
      data-testid="emde-hex-viewer"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (
          e.key === "Escape" &&
          (selectedStart !== null || activeFieldId !== null || activeByteOffset !== null)
        ) {
          e.stopPropagation();
          clearSelection();
        }
      }}
    >
      <div className="emde-hex-topbar">
        <div className="emde-hex-meta">
          {analysis.sourceKind === "intelHex" && (
            <span className="emde-hex-chip">Intel HEX</span>
          )}
          {analysis.boundStructName && (
            <span className="emde-hex-chip is-struct">{analysis.boundStructName}</span>
          )}
          <span className="emde-hex-stat">
            {formatByteCount(analysis.totalBytes)} · {analysis.endian === "big" ? "BE" : "LE"}
          </span>
          {analysis.directives.file && (
            <span className="emde-hex-file-tag" title={analysis.directives.file.path}>
              {analysis.directives.file.path}
            </span>
          )}
        </div>
        <div className="emde-hex-verify-row">
          {analysis.verifications.map((v, idx) => (
            <VerifyBadge key={`${v.algorithm}-${idx}`} v={v} />
          ))}
          {hasFields && analysis.totalBytes > 0 && (
            <div className="emde-hex-mode-seg" role="tablist" aria-label="字节流视图切换">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === "fields"}
                className={`emde-hex-mode-btn${effectiveMode === "fields" ? " is-active" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setViewMode("fields");
                }}
              >
                字段
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === "dump"}
                className={`emde-hex-mode-btn${effectiveMode === "dump" ? " is-active" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setDumpScrollToByte(selectedStart);
                  setViewMode("dump");
                }}
              >
                Dump
              </button>
            </div>
          )}
          {onOpenInspector && (
            <button
              type="button"
              className="emde-hex-inspect-btn"
              onClick={(e) => {
                e.stopPropagation();
                onOpenInspector();
              }}
              title="字节流解析设置"
              aria-label="字节流解析设置"
            >
              <SlidersHorizontal size={12} />
              <span>设置</span>
            </button>
          )}
        </div>
      </div>

      {analysis.warnings.length > 0 && (
        <div className="emde-hex-warnings">
          {analysis.warnings.map((w, i) => (
            <div key={i} className="emde-hex-warn-item">
              <AlertTriangle size={12.5} />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {analysis.totalBytes === 0 ? (
        <div className="emde-hex-empty">无字节数据</div>
      ) : effectiveMode === "fields" ? (
        <div
          className="emde-hex-frame-wrap"
          data-testid="emde-hex-frame-strip"
          onClick={(e) => {
            if (
              e.target === e.currentTarget &&
              (activeFieldId !== null || activeByteOffset !== null)
            ) {
              clearSelection();
            }
          }}
        >
          {renderFieldList(analysis.fields)}
          {trailingRange && trailingBytes && (
            <div className="emde-hex-trailing">
              <span className="emde-hex-trailing-label">
                未解析 [{trailingRange.start}
                {trailingRange.end > trailingRange.start + 1 ? `:${trailingRange.end - 1}` : ""}]
              </span>
              <span className="emde-hex-trailing-bytes">
                {trailingBytes.items.map((b, idx) => (
                  <React.Fragment key={b.offset}>
                    {idx > 0 && <span className="emde-hex-byte-sep">{" "}</span>}
                    <span
                      data-byte-offset={b.offset}
                      className={`emde-hex-byte is-interactive${hoveredByteOffset === b.offset ? " is-byte-hover" : ""}${activeByteOffset === b.offset ? " is-byte-active" : ""}`}
                      title={`[${b.offset}] = 0x${b.hex}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleClickByte(null, b.offset, b.value, e.currentTarget, e);
                      }}
                      onMouseEnter={(e) => {
                        e.stopPropagation();
                        handleHoverByte(null, b.offset, b.value, e.currentTarget, e);
                      }}
                      onMouseMove={(e) => {
                        e.stopPropagation();
                        handleHoverByte(null, b.offset, b.value, e.currentTarget, e);
                      }}
                      onMouseLeave={(e) => handleLeaveInspect(e)}
                    >
                      {b.hex}
                    </span>
                  </React.Fragment>
                ))}
                {trailingBytes.truncated && <span className="emde-hex-byte-ellipsis">…</span>}
              </span>
              <button
                type="button"
                className="emde-hex-trailing-toggle"
                onClick={() => {
                  setDumpScrollToByte(trailingRange.start);
                  setViewMode("dump");
                }}
              >
                在 Dump 中查看
              </button>
            </div>
          )}
        </div>
      ) : (
        <div data-testid="emde-hex-dump-view">
          <HexMatrixCanvas
            totalBytes={analysis.totalBytes}
            baseAddress={analysis.baseAddress}
            fileOffset={analysis.fileOffset}
            inlineBytes={inlineU8}
            fetchSlice={fetchSlice}
            fields={analysis.fields}
            theme={theme}
            selectedStart={selectedStart}
            selectedEnd={selectedEnd}
            highlightFieldRange={null}
            hoverFieldRange={null}
            scrollToByte={dumpScrollToByte}
            onSelectRange={handleSelectRawRange}
            onClearSelection={clearSelection}
            onHoverInspect={handleCanvasHoverInspect}
            onClickInspect={handleCanvasClickInspect}
            onLeaveInspect={handleLeaveInspect}
          />
        </div>
      )}
    </div>
  );
};
