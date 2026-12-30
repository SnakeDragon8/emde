import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HexFieldNode, ThemeMode } from "@/types/emde";

const BYTES_PER_ROW = 16;
const ROW_HEIGHT = 26;
const HEADER_HEIGHT = 26;
const PAGE_SIZE = 32 * 1024;
const MAX_CACHED_PAGES = 32;

interface HexCanvasPalette {
  theme: ThemeMode;
  bg: string;
  headerBg: string;
  fg: string;
  muted: string;
  border: string;
  accent: string;
  accentSoft: string;
  onAccent: string;
  fontFamily: string;
}

export interface HexAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface HexCanvasInspectPayload {
  offset: number;
  length: number;
  bytes: Uint8Array;
  ownerFieldId: string | null;
}

/** Neutral field tone helper retained for viewer export compatibility (Scheme A: calm neutral default). */
export function fieldColorCss(_colorIndex: number, _theme: ThemeMode): string {
  return "var(--emde-fg)";
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  tl: number,
  tr: number,
  br: number,
  bl: number
): void {
  const r = Math.min(w / 2, h / 2);
  const rtl = Math.min(tl, r);
  const rtr = Math.min(tr, r);
  const rbr = Math.min(br, r);
  const rbl = Math.min(bl, r);
  ctx.beginPath();
  ctx.moveTo(x + rtl, y);
  ctx.lineTo(x + w - rtr, y);
  if (rtr > 0) ctx.quadraticCurveTo(x + w, y, x + w, y + rtr);
  ctx.lineTo(x + w, y + h - rbr);
  if (rbr > 0) ctx.quadraticCurveTo(x + w, y + h, x + w - rbr, y + h);
  ctx.lineTo(x + rbl, y + h);
  if (rbl > 0) ctx.quadraticCurveTo(x, y + h, x, y + h - rbl);
  ctx.lineTo(x, y + rtl);
  if (rtl > 0) ctx.quadraticCurveTo(x, y, x + rtl, y);
  ctx.closePath();
}

export interface ByteFieldSpan {
  start: number;
  end: number;
  colorIndex: number;
  isPadding: boolean;
  fieldId: string;
}

function flattenLeafSpans(nodes: HexFieldNode[], out: ByteFieldSpan[]): void {
  for (const n of nodes) {
    if (n.children.length > 0 && n.kind === "group") {
      flattenLeafSpans(n.children, out);
    } else if (n.byteEnd > n.byteStart) {
      out.push({
        start: n.byteStart,
        end: n.byteEnd,
        colorIndex: n.colorIndex,
        isPadding: n.kind === "padding",
        fieldId: n.id,
      });
    }
  }
}

export interface HexMatrixCanvasProps {
  totalBytes: number;
  baseAddress: number;
  fileOffset: number;
  inlineBytes?: Uint8Array | null;
  fetchSlice?: (offset: number, length: number) => Promise<Uint8Array>;
  fields: HexFieldNode[];
  theme: ThemeMode;
  selectedStart: number | null;
  selectedEnd: number | null;
  highlightFieldRange: { start: number; end: number } | null;
  hoverFieldRange?: { start: number; end: number } | null;
  scrollToByte: number | null;
  maxHeight?: number;
  onSelectRange: (start: number, end: number, bytes: Uint8Array) => void;
  onClearSelection?: () => void;
  onHoverByte?: (offset: number | null) => void;
  onHoverInspect?: (
    payload: HexCanvasInspectPayload | null,
    anchorRect: HexAnchorRect | null,
    ev: React.MouseEvent<HTMLCanvasElement>
  ) => void;
  onClickInspect?: (
    payload: HexCanvasInspectPayload,
    anchorRect: HexAnchorRect,
    ev: React.MouseEvent<HTMLCanvasElement>,
    getAnchorRect: () => HexAnchorRect | null
  ) => void;
  onLeaveInspect?: (ev: React.MouseEvent<HTMLCanvasElement>) => void;
}

export const HexMatrixCanvas: React.FC<HexMatrixCanvasProps> = ({
  totalBytes,
  baseAddress,
  fileOffset,
  inlineBytes,
  fetchSlice,
  fields,
  theme,
  selectedStart,
  selectedEnd,
  highlightFieldRange,
  hoverFieldRange = null,
  scrollToByte,
  maxHeight = 340,
  onSelectRange,
  onClearSelection,
  onHoverByte,
  onHoverInspect,
  onClickInspect,
  onLeaveInspect,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pageCacheRef = useRef<Map<number, Uint8Array>>(new Map());
  const inflightPagesRef = useRef<Set<number>>(new Set());
  const fetchSliceRef = useRef(fetchSlice);
  fetchSliceRef.current = fetchSlice;
  const paletteRef = useRef<HexCanvasPalette | null>(null);
  const dragAnchorRef = useRef<number | null>(null);
  const didDragRef = useRef(false);
  const pendingClickInspectRef = useRef<{ start: number; len: number } | null>(null);
  const scrollTopRef = useRef(0);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(640);
  const [hoverByte, setHoverByte] = useState<number | null>(null);
  const [cacheTick, setCacheTick] = useState(0);

  const totalRows = Math.max(1, Math.ceil(totalBytes / BYTES_PER_ROW));
  const contentHeight = HEADER_HEIGHT + totalRows * ROW_HEIGHT + 8;
  const visibleHeight = Math.min(maxHeight, contentHeight);

  useEffect(() => {
    pageCacheRef.current.clear();
    inflightPagesRef.current.clear();
  }, [inlineBytes, fetchSlice, fileOffset, totalBytes]);

  // Flatten leaf field spans with sequential parity index so adjacent fields have calm neutral separation
  const spans = useMemo(() => {
    const list: ByteFieldSpan[] = [];
    flattenLeafSpans(fields, list);
    list.sort((a, b) => a.start - b.start);
    return list.map((sp, idx) => ({ ...sp, parity: idx % 2 }));
  }, [fields]);

  const findSpanForByte = useCallback(
    (byteOffset: number): (ByteFieldSpan & { parity: number }) | null => {
      let lo = 0;
      let hi = spans.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const sp = spans[mid];
        if (byteOffset < sp.start) hi = mid - 1;
        else if (byteOffset >= sp.end) lo = mid + 1;
        else return sp;
      }
      return null;
    },
    [spans]
  );

  const readByteCached = useCallback(
    (logicalOffset: number): number | null => {
      if (logicalOffset < 0 || logicalOffset >= totalBytes) return null;
      if (inlineBytes && logicalOffset < inlineBytes.length) {
        return inlineBytes[logicalOffset];
      }
      const pageIdx = Math.floor(logicalOffset / PAGE_SIZE);
      const page = pageCacheRef.current.get(pageIdx);
      if (page) {
        const local = logicalOffset - pageIdx * PAGE_SIZE;
        return local < page.length ? page[local] : null;
      }
      return null;
    },
    [inlineBytes, totalBytes]
  );

  const ensurePagesLoaded = useCallback(
    (startByte: number, endByte: number) => {
      const fetcher = fetchSliceRef.current;
      if (inlineBytes || !fetcher || totalBytes === 0) return;
      const firstPage = Math.max(0, Math.floor(startByte / PAGE_SIZE));
      const lastPage = Math.floor(Math.min(totalBytes - 1, endByte) / PAGE_SIZE);
      for (let p = firstPage; p <= lastPage; p++) {
        if (pageCacheRef.current.has(p) || inflightPagesRef.current.has(p)) continue;
        inflightPagesRef.current.add(p);
        const pageByteOff = p * PAGE_SIZE;
        const reqLen = Math.min(PAGE_SIZE, totalBytes - pageByteOff);
        void fetcher(fileOffset + pageByteOff, reqLen)
          .then((chunk) => {
            inflightPagesRef.current.delete(p);
            const map = pageCacheRef.current;
            if (map.size >= MAX_CACHED_PAGES) {
              const oldestKey = map.keys().next().value;
              if (oldestKey !== undefined) map.delete(oldestKey);
            }
            map.set(p, chunk);
            setCacheTick((t) => t + 1);
          })
          .catch(() => {
            inflightPagesRef.current.delete(p);
          });
      }
    },
    [inlineBytes, fileOffset, totalBytes]
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setViewportWidth(w);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (scrollToByte === null || !scrollRef.current) return;
    const row = Math.floor(scrollToByte / BYTES_PER_ROW);
    const targetY = HEADER_HEIGHT + row * ROW_HEIGHT;
    const el = scrollRef.current;
    if (targetY < el.scrollTop + HEADER_HEIGHT || targetY > el.scrollTop + el.clientHeight - ROW_HEIGHT * 2) {
      el.scrollTop = Math.max(0, targetY - HEADER_HEIGHT - ROW_HEIGHT * 2);
    }
  }, [scrollToByte]);

  const layout = useMemo(() => {
    const padX = 12;
    const addrDigits = baseAddress + totalBytes > 0xffff ? 8 : 4;
    const addrWidth = addrDigits * 8 + 18;
    const hexStart = padX + addrWidth;
    const cellW = viewportWidth < 560 ? 22 : 25;
    const midGap = 10;
    const hexWidth = BYTES_PER_ROW * cellW + midGap;
    const dividerX = hexStart + hexWidth + 8;
    const asciiStart = dividerX + 12;
    const asciiCellW = 9;
    const showAscii = viewportWidth >= asciiStart + BYTES_PER_ROW * asciiCellW + 10;
    return {
      padX,
      addrDigits,
      hexStart,
      cellW,
      midGap,
      dividerX,
      asciiStart,
      asciiCellW,
      showAscii,
    };
  }, [viewportWidth, baseAddress, totalBytes]);

  const byteColX = useCallback(
    (col: number) => layout.hexStart + col * layout.cellW + (col >= 8 ? layout.midGap : 0),
    [layout]
  );

  const getByteRangeRect = useCallback(
    (startOff: number, length: number): HexAnchorRect | null => {
      const canvas = canvasRef.current;
      if (!canvas || !canvas.isConnected || totalBytes === 0 || length <= 0) return null;
      const cRect = canvas.getBoundingClientRect();
      const firstRow = Math.floor(startOff / BYTES_PER_ROW);
      const firstCol = startOff % BYTES_PER_ROW;
      const lastOff = Math.min(totalBytes - 1, startOff + length - 1);
      const lastRow = Math.floor(lastOff / BYTES_PER_ROW);
      const lastCol = lastRow === firstRow ? lastOff % BYTES_PER_ROW : BYTES_PER_ROW - 1;
      const yTop = HEADER_HEIGHT + firstRow * ROW_HEIGHT - scrollTopRef.current + 4;
      if (yTop + ROW_HEIGHT < HEADER_HEIGHT || yTop > cRect.height) return null;
      const left = cRect.left + byteColX(firstCol);
      const right = cRect.left + byteColX(lastCol) + layout.cellW;
      const top = cRect.top + yTop + 2;
      const bottom = cRect.top + yTop + ROW_HEIGHT - 2;
      return { left, right, top, bottom };
    },
    [byteColX, layout.cellW, totalBytes]
  );

  const buildInspectPayload = useCallback(
    (start: number, len: number): HexCanvasInspectPayload | null => {
      const clampedLen = Math.min(8, Math.max(1, Math.min(len, totalBytes - start)));
      if (clampedLen <= 0 || start < 0 || start >= totalBytes) return null;
      const slice = new Uint8Array(clampedLen);
      for (let i = 0; i < clampedLen; i++) {
        const b = readByteCached(start + i);
        if (b === null) return null;
        slice[i] = b;
      }
      const firstSpan = findSpanForByte(start);
      const lastSpan = findSpanForByte(start + clampedLen - 1);
      const ownerFieldId =
        firstSpan && lastSpan && firstSpan.fieldId === lastSpan.fieldId ? firstSpan.fieldId : null;
      return { offset: start, length: clampedLen, bytes: slice, ownerFieldId };
    },
    [findSpanForByte, readByteCached, totalBytes]
  );

  const hitTestByte = useCallback(
    (clientX: number, clientY: number): number | null => {
      const canvas = canvasRef.current;
      if (!canvas || totalBytes === 0) return null;
      const rect = canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      if (y < HEADER_HEIGHT) return null;

      const row = Math.floor((scrollTop + y - HEADER_HEIGHT) / ROW_HEIGHT);
      if (row < 0 || row >= totalRows) return null;

      for (let col = 0; col < BYTES_PER_ROW; col++) {
        const cx = byteColX(col);
        if (x >= cx && x < cx + layout.cellW) {
          const off = row * BYTES_PER_ROW + col;
          return off < totalBytes ? off : null;
        }
      }
      if (layout.showAscii) {
        const ax = x - layout.asciiStart;
        if (ax >= 0 && ax < BYTES_PER_ROW * layout.asciiCellW) {
          const col = Math.floor(ax / layout.asciiCellW);
          const off = row * BYTES_PER_ROW + col;
          return off < totalBytes ? off : null;
        }
      }
      return null;
    },
    [byteColX, layout, scrollTop, totalBytes, totalRows]
  );

  // Paint visible Canvas viewport (Scheme A: calm neutral field bands, crisp per-byte hover & ASCII sync)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(300, viewportWidth);
    const h = visibleHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let pal = paletteRef.current;
    if (!pal || pal.theme !== theme) {
      const cs = getComputedStyle(canvas);
      pal = {
        theme,
        bg:
          cs.getPropertyValue("--emde-bg-code").trim() ||
          (theme === "dark" ? "#151517" : theme === "sepia" ? "#f7f5eb" : "#ffffff"),
        headerBg:
          cs.getPropertyValue("--emde-bg-subtle").trim() ||
          (theme === "dark" ? "#242427" : theme === "sepia" ? "#f2f0e5" : "#f5f5f7"),
        fg:
          cs.getPropertyValue("--emde-fg").trim() ||
          (theme === "dark" ? "#f5f5f7" : theme === "sepia" ? "#100f0f" : "#1d1d1f"),
        muted:
          cs.getPropertyValue("--emde-fg-muted").trim() ||
          (theme === "dark" ? "#86868b" : theme === "sepia" ? "#6f6e69" : "#6e6e73"),
        border:
          cs.getPropertyValue("--emde-border").trim() ||
          (theme === "dark" ? "#38383d" : theme === "sepia" ? "#e6e4d9" : "#d2d2d7"),
        accent:
          cs.getPropertyValue("--emde-accent").trim() ||
          (theme === "dark" ? "#2997ff" : theme === "sepia" ? "#24837b" : "#0066cc"),
        accentSoft:
          cs.getPropertyValue("--emde-accent-soft").trim() ||
          (theme === "dark"
            ? "rgba(41, 151, 255, 0.16)"
            : theme === "sepia"
            ? "rgba(36, 131, 123, 0.11)"
            : "rgba(0, 102, 204, 0.10)"),
        onAccent:
          cs.getPropertyValue("--emde-on-accent").trim() ||
          (theme === "dark" ? "#0c121a" : theme === "sepia" ? "#fffcf0" : "#ffffff"),
        fontFamily:
          cs.getPropertyValue("--emde-font-mono").trim() || '"JetBrains Mono", Consolas, monospace',
      };
      paletteRef.current = pal;
    }
    const { bg, headerBg, fg, muted, border, accent, accentSoft, onAccent, fontFamily } = pal;

    // Two subtle neutral bands for adjacent fields so boundaries read cleanly with zero rainbow clutter
    const neutralEven =
      theme === "dark"
        ? "rgba(255, 255, 255, 0.068)"
        : theme === "sepia"
        ? "rgba(16, 15, 15, 0.052)"
        : "rgba(15, 23, 42, 0.055)";
    const neutralOdd =
      theme === "dark"
        ? "rgba(255, 255, 255, 0.026)"
        : theme === "sepia"
        ? "rgba(16, 15, 15, 0.018)"
        : "rgba(15, 23, 42, 0.018)";
    const neutralBorder =
      theme === "dark"
        ? "rgba(255, 255, 255, 0.10)"
        : theme === "sepia"
        ? "rgba(16, 15, 15, 0.09)"
        : "rgba(15, 23, 42, 0.09)";
    const fieldHoverTint =
      theme === "dark"
        ? "rgba(255, 255, 255, 0.095)"
        : theme === "sepia"
        ? "rgba(16, 15, 15, 0.075)"
        : "rgba(15, 23, 42, 0.08)";

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    const firstRow = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT));
    const visibleRows = Math.ceil((h - HEADER_HEIGHT) / ROW_HEIGHT) + 1;
    const lastRow = Math.min(totalRows - 1, firstRow + visibleRows);

    ensurePagesLoaded(firstRow * BYTES_PER_ROW, (lastRow + 1) * BYTES_PER_ROW);

    if (layout.showAscii) {
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(layout.dividerX + 0.5, HEADER_HEIGHT);
      ctx.lineTo(layout.dividerX + 0.5, h);
      ctx.stroke();
    }

    // Active hover range: either external table-row hover or hovered byte's owning field
    const hoveredSpan = hoverByte !== null ? findSpanForByte(hoverByte) : null;
    const effectiveHoverRange =
      hoverFieldRange ??
      (hoveredSpan ? { start: hoveredSpan.start, end: hoveredSpan.end } : null);

    ctx.font = `500 12.5px ${fontFamily}`;
    ctx.textBaseline = "middle";

    // Linear cursor across sorted `spans` replaces ~720 binary searches per paint with O(1) stepping
    let spanCursor = 0;
    const firstByte = firstRow * BYTES_PER_ROW;
    while (spanCursor < spans.length && spans[spanCursor].end <= firstByte) {
      spanCursor += 1;
    }

    for (let row = firstRow; row <= lastRow; row++) {
      const yTop = HEADER_HEIGHT + row * ROW_HEIGHT - scrollTop + 4;
      const yMid = yTop + ROW_HEIGHT / 2 + 0.5;
      const pillY = yTop + 3;
      const pillH = ROW_HEIGHT - 6;
      if (yTop + ROW_HEIGHT < HEADER_HEIGHT || yTop > h) continue;

      if (row % 2 === 1) {
        ctx.fillStyle =
          theme === "dark"
            ? "rgba(255,255,255,0.016)"
            : theme === "sepia"
            ? "rgba(16,15,15,0.016)"
            : "rgba(15,23,42,0.016)";
        ctx.fillRect(0, yTop, w, ROW_HEIGHT);
      }

      ctx.textAlign = "left";
      const rowAddr = baseAddress + row * BYTES_PER_ROW;
      ctx.fillStyle = muted;
      ctx.fillText(
        rowAddr.toString(16).toUpperCase().padStart(layout.addrDigits, "0"),
        layout.padX,
        yMid
      );

      ctx.textAlign = "center";
      for (let col = 0; col < BYTES_PER_ROW; col++) {
        const off = row * BYTES_PER_ROW + col;
        if (off >= totalBytes) break;

        const cx = byteColX(col);
        while (spanCursor < spans.length && spans[spanCursor].end <= off) {
          spanCursor += 1;
        }
        const candSpan = spanCursor < spans.length ? spans[spanCursor] : null;
        const span = candSpan && off >= candSpan.start && off < candSpan.end ? candSpan : null;
        const isSelected =
          selectedStart !== null &&
          selectedEnd !== null &&
          off >= selectedStart &&
          off < selectedEnd;
        const isFieldFocus =
          highlightFieldRange !== null &&
          off >= highlightFieldRange.start &&
          off < highlightFieldRange.end;
        const isFieldHover =
          effectiveHoverRange !== null &&
          off >= effectiveHoverRange.start &&
          off < effectiveHoverRange.end;
        const isDirectHover = hoverByte === off;

        // 1. Calm neutral field grouping band (contiguous across same field)
        if (span && !isSelected) {
          const sameLeft = col > 0 && col !== 8 && off > span.start;
          const sameRight = col < BYTES_PER_ROW - 1 && col !== 7 && off + 1 < span.end;
          const bx = sameLeft ? cx : cx + 1.5;
          const bw = layout.cellW - (sameLeft ? 0 : 1.5) - (sameRight ? 0 : 1.5);
          const rl = sameLeft ? 0 : 4;
          const rr = sameRight ? 0 : 4;
          ctx.fillStyle = isFieldHover
            ? hoverFieldRange
              ? accentSoft
              : fieldHoverTint
            : span.isPadding
              ? "transparent"
              : span.parity === 0
                ? neutralEven
                : neutralOdd;
          drawRoundedRectPath(ctx, bx, pillY, bw, pillH, rl, rr, rr, rl);
          ctx.fill();

          if (isFieldFocus || (isFieldHover && hoverFieldRange)) {
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1;
            ctx.stroke();
          } else if (span.isPadding) {
            ctx.strokeStyle = neutralBorder;
            ctx.lineWidth = 1;
            ctx.stroke();
          }
        }

        // 2. Per-byte direct hover pill (clear 1-byte target inside both structured fields & raw bytes)
        if (isDirectHover && !isSelected) {
          ctx.fillStyle = accentSoft;
          drawRoundedRectPath(ctx, cx + 1.5, pillY, layout.cellW - 3, pillH, 4, 4, 4, 4);
          ctx.fill();
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        // 3. Active selection highlight
        if (isSelected) {
          const selLeft =
            col > 0 && col !== 8 && selectedStart !== null && off - 1 >= selectedStart;
          const selRight =
            col < BYTES_PER_ROW - 1 &&
            col !== 7 &&
            selectedEnd !== null &&
            off + 1 < selectedEnd;
          const sx = selLeft ? cx : cx + 1.5;
          const sw = layout.cellW - (selLeft ? 0 : 1.5) - (selRight ? 0 : 1.5);
          ctx.fillStyle = accent;
          drawRoundedRectPath(
            ctx,
            sx,
            pillY,
            sw,
            pillH,
            selLeft ? 0 : 4,
            selRight ? 0 : 4,
            selRight ? 0 : 4,
            selLeft ? 0 : 4
          );
          ctx.fill();
        }

        const byteVal = readByteCached(off);
        const hexText = byteVal === null ? "··" : byteVal.toString(16).toUpperCase().padStart(2, "0");
        ctx.fillStyle = isSelected
          ? onAccent
          : isDirectHover || (isFieldHover && hoverFieldRange)
            ? accent
            : span?.isPadding
              ? muted
              : fg;
        ctx.fillText(hexText, cx + layout.cellW / 2, yMid);

        // Centered ASCII column (1-to-1 synced with exact hovered byte & active selection)
        if (layout.showAscii) {
          const ax = layout.asciiStart + col * layout.asciiCellW;
          if (isSelected) {
            ctx.fillStyle = accent;
            drawRoundedRectPath(ctx, ax, pillY, layout.asciiCellW, pillH, 3, 3, 3, 3);
            ctx.fill();
          } else if (isDirectHover) {
            ctx.fillStyle = accentSoft;
            drawRoundedRectPath(ctx, ax, pillY, layout.asciiCellW, pillH, 3, 3, 3, 3);
            ctx.fill();
          } else if (isFieldHover) {
            ctx.fillStyle = fieldHoverTint;
            drawRoundedRectPath(ctx, ax, pillY, layout.asciiCellW, pillH, 2, 2, 2, 2);
            ctx.fill();
          }
          const ch =
            byteVal === null
              ? "·"
              : byteVal >= 0x20 && byteVal <= 0x7e
                ? String.fromCharCode(byteVal)
                : ".";
          ctx.fillStyle = isSelected
            ? onAccent
            : isDirectHover
              ? accent
              : ch === "."
                ? muted
                : fg;
          ctx.fillText(ch, ax + layout.asciiCellW / 2, yMid);
        }
      }
    }

    // Sticky column header
    ctx.fillStyle = headerBg;
    ctx.fillRect(0, 0, w, HEADER_HEIGHT);
    ctx.strokeStyle = border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, HEADER_HEIGHT - 0.5);
    ctx.lineTo(w, HEADER_HEIGHT - 0.5);
    ctx.stroke();

    ctx.font = `500 11.5px ${fontFamily}`;
    ctx.fillStyle = muted;
    ctx.textAlign = "center";
    for (let col = 0; col < BYTES_PER_ROW; col++) {
      ctx.fillText(
        col.toString(16).toUpperCase().padStart(2, "0"),
        byteColX(col) + layout.cellW / 2,
        HEADER_HEIGHT / 2 + 0.5
      );
    }

    if (layout.showAscii) {
      ctx.textAlign = "left";
      ctx.fillText("ASCII", layout.asciiStart + 1, HEADER_HEIGHT / 2 + 0.5);
    }
  }, [
    baseAddress,
    byteColX,
    cacheTick,
    ensurePagesLoaded,
    findSpanForByte,
    highlightFieldRange,
    hoverByte,
    hoverFieldRange,
    layout,
    readByteCached,
    scrollTop,
    selectedEnd,
    selectedStart,
    theme,
    totalBytes,
    totalRows,
    viewportWidth,
    visibleHeight,
  ]);

  const emitSelection = useCallback(
    (a: number, b: number) => {
      const start = Math.min(a, b);
      const end = Math.min(totalBytes, Math.max(a, b) + 1);
      const len = Math.min(8, end - start);
      const slice = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        slice[i] = readByteCached(start + i) ?? 0;
      }
      onSelectRange(start, end, slice);
    },
    [onSelectRange, readByteCached, totalBytes]
  );

  const resolveInspectRangeForByte = useCallback(
    (off: number): { start: number; len: number } => {
      if (
        selectedStart !== null &&
        selectedEnd !== null &&
        selectedEnd - selectedStart > 1 &&
        selectedEnd - selectedStart <= 8 &&
        off >= selectedStart &&
        off < selectedEnd
      ) {
        return { start: selectedStart, len: selectedEnd - selectedStart };
      }
      return { start: off, len: 1 };
    },
    [selectedEnd, selectedStart]
  );

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const off = hitTestByte(e.clientX, e.clientY);
    if (off === null) {
      dragAnchorRef.current = null;
      didDragRef.current = false;
      pendingClickInspectRef.current = null;
      onClearSelection?.();
      return;
    }

    const isModifierNav =
      e.ctrlKey ||
      e.metaKey ||
      (typeof document !== "undefined" &&
        document.documentElement.classList.contains("emde-ctrl-locked"));

    // Ctrl+Click inside an active 2..8-byte selection preserves that multi-byte range for inspection
    if (
      isModifierNav &&
      selectedStart !== null &&
      selectedEnd !== null &&
      selectedEnd - selectedStart > 1 &&
      selectedEnd - selectedStart <= 8 &&
      off >= selectedStart &&
      off < selectedEnd
    ) {
      dragAnchorRef.current = null;
      didDragRef.current = false;
      pendingClickInspectRef.current = { start: selectedStart, len: selectedEnd - selectedStart };
      return;
    }

    // Plain clicking the already-selected single byte toggles selection off cleanly
    if (!isModifierNav && selectedStart === off && selectedEnd === off + 1) {
      dragAnchorRef.current = null;
      didDragRef.current = false;
      pendingClickInspectRef.current = null;
      onClearSelection?.();
      return;
    }

    dragAnchorRef.current = off;
    didDragRef.current = false;
    pendingClickInspectRef.current = { start: off, len: 1 };
    emitSelection(off, off);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const off = hitTestByte(e.clientX, e.clientY);
    if (off !== hoverByte) {
      setHoverByte(off);
      onHoverByte?.(off);
    }
    if (dragAnchorRef.current !== null && off !== null && (e.buttons & 1) === 1) {
      if (off !== dragAnchorRef.current) {
        didDragRef.current = true;
        pendingClickInspectRef.current = null;
      }
      emitSelection(dragAnchorRef.current, off);
      return;
    }
    if (onHoverInspect) {
      if (off === null) {
        onHoverInspect(null, null, e);
      } else {
        const range = resolveInspectRangeForByte(off);
        const payload = buildInspectPayload(range.start, range.len);
        const rect = payload ? getByteRangeRect(range.start, range.len) : null;
        onHoverInspect(payload, rect, e);
      }
    }
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const pending = pendingClickInspectRef.current;
    const wasDrag = didDragRef.current;
    dragAnchorRef.current = null;
    didDragRef.current = false;
    pendingClickInspectRef.current = null;

    if (!wasDrag && pending && onClickInspect) {
      const payload = buildInspectPayload(pending.start, pending.len);
      const rect = payload ? getByteRangeRect(pending.start, pending.len) : null;
      if (payload && rect) {
        const { start, len } = pending;
        onClickInspect(payload, rect, e, () => getByteRangeRect(start, len));
      }
    }
  };

  const handleMouseLeave = (e: React.MouseEvent<HTMLCanvasElement>) => {
    dragAnchorRef.current = null;
    pendingClickInspectRef.current = null;
    if (hoverByte !== null) {
      setHoverByte(null);
      onHoverByte?.(null);
    }
    onHoverInspect?.(null, null, e);
    onLeaveInspect?.(e);
  };

  const scrollRafRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  return (
    <div
      ref={scrollRef}
      className="emde-hex-canvas-scroll"
      style={{ height: `${visibleHeight}px` }}
      onScroll={(e) => {
        scrollTopRef.current = e.currentTarget.scrollTop;
        if (scrollRafRef.current === null) {
          scrollRafRef.current = window.requestAnimationFrame(() => {
            scrollRafRef.current = null;
            setScrollTop(scrollTopRef.current);
          });
        }
      }}
    >
      <div
        className="emde-hex-canvas-spacer"
        style={{ height: `${contentHeight}px`, position: "relative" }}
      >
        <canvas
          ref={canvasRef}
          className="emde-hex-canvas"
          style={{ position: "sticky", top: 0, display: "block" }}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseLeave}
        />
      </div>
    </div>
  );
};
