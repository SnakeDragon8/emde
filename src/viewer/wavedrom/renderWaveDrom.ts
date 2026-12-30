//! Lightweight, zero-eval, offline WaveJSON -> SVG timing diagram & bitfield renderer.
//! Scheme C (Modern restrained signal-tinted timing diagram):
//! - Automatic non-overlapping stacked dimension lanes for same-row `edge` spans
//! - Restrained 5-tone semantic palette + monochrome suppression for monotonic counters
//! - Theme-reactive CSS tokens (`light` / `sepia` / `dark`), zero external CDN, zero eval

export interface WaveSignalItem {
  name?: string;
  wave?: string;
  data?: string | string[];
  node?: string;
  phase?: number;
  period?: number;
}

export type WaveSignalEntry = WaveSignalItem | [string, ...WaveSignalEntry[]];

export interface WaveRegField {
  bits: number;
  name?: string | number;
  attr?: string | string[];
  type?: number;
}

export interface WaveDromDoc {
  signal?: WaveSignalEntry[];
  reg?: WaveRegField[];
  head?: { text?: string; tick?: number; tock?: number };
  foot?: { text?: string; tick?: number; tock?: number };
  edge?: string[];
  config?: { hscale?: number; bits?: number; lanes?: number; hspace?: number };
}

export interface WaveDromPlotGeometry {
  labelW: number;
  stepW: number;
  steps: number;
  topY: number;
  bottomY: number;
}

export interface RenderedWaveDrom {
  svg: string;
  width: number;
  height: number;
  title?: string;
  plot?: WaveDromPlotGeometry;
}

export interface WaveDromDisplaySize {
  width: number;
  height: number;
  scale: number;
  scrollable: boolean;
}

export const WAVEDROM_MIN_READABLE_SCALE = 0.86;

/**
 * Safe relaxed-JSON (JSON5-like) parser supporting unquoted object keys, single-quoted strings,
 * trailing commas, and `//` or `/* *\/` comments — strictly zero `eval` / `Function`.
 */
export function parseRelaxedWaveJson(raw: string): WaveDromDoc {
  let i = 0;
  const s = raw;
  const len = s.length;

  const skipWs = () => {
    while (i < len) {
      const ch = s[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i++;
      } else if (ch === "/" && s[i + 1] === "/") {
        i += 2;
        while (i < len && s[i] !== "\n") i++;
      } else if (ch === "/" && s[i + 1] === "*") {
        i += 2;
        while (i + 1 < len && !(s[i] === "*" && s[i + 1] === "/")) i++;
        i = Math.min(len, i + 2);
      } else {
        break;
      }
    }
  };

  const parseString = (quote: string): string => {
    i++; // opening quote
    let out = "";
    while (i < len) {
      const ch = s[i++];
      if (ch === quote) return out;
      if (ch === "\\" && i < len) {
        const esc = s[i++];
        if (esc === "n") out += "\n";
        else if (esc === "t") out += "\t";
        else if (esc === "r") out += "\r";
        else if (esc === "u" && i + 4 <= len) {
          const hex = s.slice(i, i + 4);
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else {
          out += esc;
        }
      } else {
        out += ch;
      }
    }
    throw new Error("未闭合的字符串字面量");
  };

  const parseValue = (): unknown => {
    skipWs();
    if (i >= len) throw new Error("WaveJSON 意外结束");
    const ch = s[i];
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (ch === '"' || ch === "'") return parseString(ch);
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    if (s.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (s.startsWith("false", i)) {
      i += 5;
      return false;
    }
    if (s.startsWith("null", i)) {
      i += 4;
      return null;
    }
    throw new Error(`WaveJSON 第 ${i + 1} 字符处语法无效：'${ch}'`);
  };

  const parseNumber = (): number => {
    const start = i;
    if (s[i] === "-") i++;
    if (s[i] === "0" && (s[i + 1] === "x" || s[i + 1] === "X")) {
      i += 2;
      while (i < len && /[0-9a-fA-F]/.test(s[i])) i++;
      return parseInt(s.slice(start, i), 16);
    }
    while (i < len && /[0-9.eE+-]/.test(s[i])) i++;
    const num = Number(s.slice(start, i));
    if (Number.isNaN(num)) throw new Error(`无效数字：${s.slice(start, i)}`);
    return num;
  };

  const parseKey = (): string => {
    skipWs();
    if (s[i] === '"' || s[i] === "'") return parseString(s[i]);
    const start = i;
    while (i < len && /[A-Za-z0-9_$-]/.test(s[i])) i++;
    if (i === start) throw new Error(`对象键名语法错误（位置 ${i + 1}）`);
    return s.slice(start, i);
  };

  const parseObject = (): Record<string, unknown> => {
    i++; // `{`
    const obj: Record<string, unknown> = {};
    while (i < len) {
      skipWs();
      if (s[i] === "}") {
        i++;
        return obj;
      }
      const key = parseKey();
      skipWs();
      if (s[i] !== ":") throw new Error(`键 "${key}" 后缺少 ':'`);
      i++;
      obj[key] = parseValue();
      skipWs();
      if (s[i] === ",") {
        i++;
      } else if (s[i] === "}") {
        i++;
        return obj;
      } else {
        throw new Error(`对象中缺少 ',' 或 '}'（位置 ${i + 1}）`);
      }
    }
    throw new Error("缺少闭合 '}'");
  };

  const parseArray = (): unknown[] => {
    i++; // `[`
    const arr: unknown[] = [];
    while (i < len) {
      skipWs();
      if (s[i] === "]") {
        i++;
        return arr;
      }
      arr.push(parseValue());
      skipWs();
      if (s[i] === ",") {
        i++;
      } else if (s[i] === "]") {
        i++;
        return arr;
      } else {
        throw new Error(`数组中缺少 ',' 或 ']'（位置 ${i + 1}）`);
      }
    }
    throw new Error("缺少闭合 ']'");
  };

  const parsed = parseValue();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("WaveJSON 根节点必须是对象 `{ signal: [...] }` 或 `{ reg: [...] }`");
  }
  return parsed as WaveDromDoc;
}

const BUS_TONE_COUNT = 5;

function busFillToken(idx: number): string {
  const n = ((idx % BUS_TONE_COUNT) + BUS_TONE_COUNT) % BUS_TONE_COUNT;
  return `var(--emde-wd-bus-${n}-fill)`;
}

function busStrokeToken(idx: number): string {
  const n = ((idx % BUS_TONE_COUNT) + BUS_TONE_COUNT) % BUS_TONE_COUNT;
  return `var(--emde-wd-bus-${n}-stroke)`;
}

function escXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function hashId(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Measures approximate visual column width (CJK full-width chars count ~1.85 cols). */
export function measureVisualCols(text: string): number {
  let cols = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    cols += code > 0x2e7f ? 1.85 : 1;
  }
  return cols;
}

/**
 * Detects monotonically cycling counter rows (e.g. `"2.34567893456789"`) where WaveDrom authors
 * cycle digits merely to separate adjacent cells; renders them in calm unified slate instead of rainbow.
 */
function isCounterSequenceWave(wave: string): boolean {
  const distinct = new Set<string>();
  for (const ch of wave) {
    if (ch >= "3" && ch <= "9") distinct.add(ch);
  }
  return distinct.size >= 5;
}

export function computeWaveDromDisplaySize(
  natW: number,
  natH: number,
  availW: number,
  minScale = WAVEDROM_MIN_READABLE_SCALE
): WaveDromDisplaySize {
  const safeW = Number.isFinite(natW) && natW > 0 ? natW : 600;
  const safeH = Number.isFinite(natH) && natH > 0 ? natH : 200;
  const safeAvail = Number.isFinite(availW) && availW > 0 ? availW : safeW;

  if (safeW <= safeAvail) {
    return {
      width: Math.round(safeW),
      height: Math.round(safeH),
      scale: 1,
      scrollable: false,
    };
  }

  const scale = Math.max(minScale, safeAvail / safeW);
  const width = Math.round(safeW * scale);
  const height = Math.round(safeH * scale);
  return {
    width,
    height,
    scale,
    scrollable: width > safeAvail + 2,
  };
}

interface FlatRow {
  item: WaveSignalItem;
  groupDepth: number;
  groupStart?: string;
}

function flattenSignals(entries: WaveSignalEntry[], depth = 0, out: FlatRow[] = []): FlatRow[] {
  for (const e of entries) {
    if (Array.isArray(e)) {
      const [label, ...children] = e;
      const before = out.length;
      flattenSignals(children, depth + 1, out);
      if (out.length > before && typeof label === "string") {
        out[before].groupStart = label;
      }
    } else if (e && typeof e === "object") {
      out.push({ item: e, groupDepth: depth });
    }
  }
  return out;
}

interface SignalSegment {
  ch: string;
  start: number;
  span: number;
  label?: string;
}

function parseSignalSegments(item: WaveSignalItem): SignalSegment[] {
  const wave = item.wave ?? "";
  const dataArr: string[] = Array.isArray(item.data)
    ? item.data.map(String)
    : typeof item.data === "string"
      ? item.data.trim().split(/\s+/).filter(Boolean)
      : [];
  let dataIdx = 0;
  const segs: SignalSegment[] = [];
  for (let k = 0; k < wave.length; k++) {
    const ch = wave[k];
    if (ch === "." && segs.length > 0) {
      segs[segs.length - 1].span += 1;
    } else {
      let lbl: string | undefined;
      if ("=23456789".includes(ch)) {
        lbl = dataArr[dataIdx++] ?? "";
      }
      segs.push({ ch, start: k, span: 1, label: lbl });
    }
  }
  return segs;
}

function renderRegDiagram(doc: WaveDromDoc): RenderedWaveDrom {
  const fields = doc.reg ?? [];
  const totalBits = doc.config?.bits ?? fields.reduce((acc, f) => acc + (f.bits || 1), 0);
  const bitW = 38;
  const padX = 16;
  const topY = 26;
  const boxH = 38;
  const width = padX * 2 + totalBits * bitW;
  const height = topY + boxH + 34;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" class="emde-wavedrom-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`
  );

  let bitPos = 0;
  fields.forEach((f, idx) => {
    const bits = Math.max(1, f.bits || 1);
    const lsb = bitPos;
    const msb = bitPos + bits - 1;
    bitPos += bits;

    const x = padX + (totalBits - 1 - msb) * bitW;
    const w = bits * bitW;
    const hasName = f.name !== undefined && String(f.name).length > 0;
    const toneIdx = hasName ? (f.type ?? idx) : 0;
    const fill = hasName ? busFillToken(toneIdx) : "var(--emde-bg-subtle)";
    const stroke = hasName ? busStrokeToken(toneIdx) : "var(--emde-wd-undef-stroke)";

    parts.push(
      `<rect x="${x}" y="${topY}" width="${w}" height="${boxH}" rx="4" fill="${fill}" stroke="${stroke}" stroke-width="1.25"/>`
    );
    parts.push(`<text x="${x + 4}" y="${topY - 7}" class="emde-wd-tick">${msb}</text>`);
    if (bits > 1) {
      parts.push(
        `<text x="${x + w - 4}" y="${topY - 7}" text-anchor="end" class="emde-wd-tick">${lsb}</text>`
      );
    }
    if (hasName) {
      parts.push(
        `<text x="${x + w / 2}" y="${topY + boxH / 2 + 4}" text-anchor="middle" class="emde-wd-data">${escXml(String(f.name))}</text>`
      );
    }
    if (f.attr) {
      const attrStr = Array.isArray(f.attr) ? f.attr.join(" ") : String(f.attr);
      parts.push(
        `<text x="${x + w / 2}" y="${topY + boxH + 16}" text-anchor="middle" class="emde-wd-tick">${escXml(attrStr)}</text>`
      );
    }
  });

  parts.push("</svg>");
  return { svg: parts.join(""), width, height, title: doc.head?.text };
}

interface NodeAnchor {
  row: number;
  step: number;
  x: number;
}

interface ParsedEdge {
  from: NodeAnchor;
  to: NodeAnchor;
  op: string;
  label: string;
}

interface StackedDimEdge extends ParsedEdge {
  row: number;
  lane: number;
  xL: number;
  xR: number;
  lblW: number;
}

interface WdRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PlacedCrossEdge {
  edge: ParsedEdge;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  mx: number;
  my: number;
  isCurved: boolean;
  isBidi: boolean;
  labelBox?: WdRect;
  anchorPt?: { x: number; y: number };
}

function wdRectOverlapArea(a: WdRect, b: WdRect, pad = 0): number {
  const xOverlap = Math.min(a.x + a.w + pad, b.x + b.w) - Math.max(a.x - pad, b.x);
  if (xOverlap <= 0) return 0;
  const yOverlap = Math.min(a.y + a.h + pad, b.y + b.h) - Math.max(a.y - pad, b.y);
  if (yOverlap <= 0) return 0;
  return xOverlap * yOverlap;
}

function sampleCrossEdge(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  mx: number,
  isCurved: boolean,
  t: number
): { x: number; y: number } {
  if (!isCurved) {
    return { x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t };
  }
  const u = 1 - t;
  // Cubic Bezier with control points (mx, y1) and (mx, y2)
  const x = u * u * u * x1 + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * x2;
  const y = u * u * u * y1 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y2;
  return { x, y };
}

/**
 * Render a WaveJSON document string into a theme-adaptive inline SVG + plot geometry.
 */
export function renderWaveDromDiagram(rawCode: string, idSuffix = ""): RenderedWaveDrom {
  const doc = parseRelaxedWaveJson(rawCode);
  if (Array.isArray(doc.reg) && doc.reg.length > 0 && !doc.signal) {
    return renderRegDiagram(doc);
  }
  const rows = flattenSignals(doc.signal ?? []);
  if (rows.length === 0) {
    throw new Error("WaveJSON 缺少有效的 signal 或 reg 定义");
  }

  const uid = idSuffix ? `${hashId(rawCode)}-${idSuffix}` : hashId(rawCode);
  const hatchId = `emde-wd-hatch-${uid}`;
  const arrRId = `emde-wd-arrr-${uid}`;
  const arrLId = `emde-wd-arrl-${uid}`;

  const hscale = Math.max(0.5, Math.min(4, Number(doc.config?.hscale) || 1));
  const rowSegments = rows.map((r) => parseSignalSegments(r.item));

  const maxNameCols = rows.reduce((m, r) => Math.max(m, measureVisualCols(r.item.name ?? "")), 6);
  const labelW = Math.round(Math.max(96, Math.min(176, maxNameCols * 7.6 + 26)));

  const maxSteps = rows.reduce((m, r) => {
    const period = Math.max(1, Number(r.item.period) || 1);
    return Math.max(m, (r.item.wave?.length ?? 0) * period);
  }, 4);

  // Auto-size minimum step width so long bus labels (e.g. `0xA0(W)+ACK`) never spill outside cells
  let baseStepW = Math.round(46 * hscale);
  for (let i = 0; i < rows.length; i++) {
    const period = Math.max(1, Number(rows[i].item.period) || 1);
    for (const seg of rowSegments[i]) {
      if (seg.label) {
        const needed = (measureVisualCols(seg.label) * 6.8 + 20) / (seg.span * period);
        if (needed > baseStepW) {
          baseStepW = Math.min(Math.round(64 * hscale), Math.ceil(needed));
        }
      }
    }
  }
  const stepW = baseStepW;

  const rowH = 42;
  const waveTopPad = 10;
  const waveH = 22;

  // Record exact transition-edge anchor coordinates for named `node` markers
  const nodeAnchors = new Map<string, NodeAnchor>();
  rows.forEach((row, rIdx) => {
    const nodeStr = row.item.node;
    if (!nodeStr) return;
    const period = Math.max(1, Number(row.item.period) || 1);
    const cellW = stepW * period;
    for (let k = 0; k < nodeStr.length; k++) {
      const nc = nodeStr[k];
      if (nc !== "." && nc !== " ") {
        nodeAnchors.set(nc, { row: rIdx, step: k, x: labelW + k * cellW });
      }
    }
  });

  // Separate same-row timing spans vs cross-row causal edges, and interval-pack same-row spans
  const sameRowDims: StackedDimEdge[] = [];
  const crossRowEdges: ParsedEdge[] = [];
  const rowExtraTop = new Array<number>(rows.length).fill(0);
  const DIM_LANE_H = 26;

  if (Array.isArray(doc.edge)) {
    const byRow = new Map<number, ParsedEdge[]>();
    for (const edgeSpec of doc.edge) {
      const m = /^\s*([A-Za-z0-9])\s*(<?[-~]+>?)\s*([A-Za-z0-9])\s*(.*)$/.exec(edgeSpec);
      if (!m) continue;
      const fromPt = nodeAnchors.get(m[1]);
      const toPt = nodeAnchors.get(m[3]);
      if (!fromPt || !toPt) continue;
      const parsed: ParsedEdge = { from: fromPt, to: toPt, op: m[2], label: m[4].trim() };
      if (fromPt.row === toPt.row) {
        const list = byRow.get(fromPt.row) ?? [];
        list.push(parsed);
        byRow.set(fromPt.row, list);
      } else {
        crossRowEdges.push(parsed);
      }
    }

    for (const [rIdx, list] of byRow.entries()) {
      // Inner shorter spans sit closest to the waveform (lane 0), enclosing spans stack neatly above
      list.sort((a, b) => Math.abs(a.to.x - a.from.x) - Math.abs(b.to.x - b.from.x));
      const lanes: Array<Array<{ l: number; r: number }>> = [];
      for (const e of list) {
        const xL = Math.min(e.from.x, e.to.x);
        const xR = Math.max(e.from.x, e.to.x);
        const lblW = e.label ? Math.round(measureVisualCols(e.label) * 6.8 + 14) : 0;
        const mid = (xL + xR) / 2;
        const boxL = Math.min(xL, mid - lblW / 2) - 8;
        const boxR = Math.max(xR, mid + lblW / 2) + 8;

        let chosen = 0;
        while (chosen < lanes.length) {
          const overlaps = lanes[chosen].some((iv) => !(boxR <= iv.l || boxL >= iv.r));
          if (!overlaps) break;
          chosen++;
        }
        if (!lanes[chosen]) lanes[chosen] = [];
        lanes[chosen].push({ l: boxL, r: boxR });
        sameRowDims.push({ ...e, row: rIdx, lane: chosen, xL, xR, lblW });
      }
      rowExtraTop[rIdx] = lanes.length * DIM_LANE_H + 12;
    }

    // Reserve breathing corridor for adjacent cross-row labeled edges so they never crush into same-row callouts
    const crossCorridorAdded = new Set<number>();
    for (const e of crossRowEdges) {
      if (!e.label) continue;
      const lower = Math.max(e.from.row, e.to.row);
      const upper = Math.min(e.from.row, e.to.row);
      if (lower === upper + 1 && !crossCorridorAdded.has(lower)) {
        crossCorridorAdded.add(lower);
        rowExtraTop[lower] = rowExtraTop[lower] > 0 ? rowExtraTop[lower] + 22 : 24;
      }
    }
  }

  const hasHeadText = Boolean(doc.head?.text);
  const hasHeadTick = doc.head?.tick !== undefined || doc.head?.tock !== undefined;
  const hasFootText = Boolean(doc.foot?.text);
  const hasFootTick = doc.foot?.tick !== undefined || doc.foot?.tock !== undefined;

  const titleBarH = hasHeadText ? 36 : 0;
  const topTickH = hasHeadTick ? 22 : 0;
  const plotTop = titleBarH + topTickH;

  const rowY: number[] = [];
  let curY = plotTop + 6;
  for (let i = 0; i < rows.length; i++) {
    curY += rowExtraTop[i];
    rowY.push(curY);
    curY += rowH;
  }
  const plotBottom = curY + 4;
  const footTickH = hasFootTick ? 20 : 0;
  const footTextH = hasFootText ? 28 : 0;
  const bottomPad = footTickH + footTextH > 0 ? 4 : 8;

  const baseWidth = Math.round(labelW + maxSteps * stepW + 24);

  // Unified 2D collision layout across same-row dimensions, waveform bands, and cross-row labels
  const occupiedLabelRects: WdRect[] = [];
  let maxRightEdge = baseWidth;

  for (const dim of sameRowDims) {
    const waveTopY = rowY[dim.row] + waveTopPad;
    const barY = waveTopY - 10 - dim.lane * DIM_LANE_H;
    const mid = (dim.xL + dim.xR) / 2;
    const boxW = dim.label ? Math.max(24, dim.lblW) : Math.max(12, dim.xR - dim.xL);
    const rect: WdRect = {
      x: mid - boxW / 2,
      y: barY - 18,
      w: boxW,
      h: 22,
    };
    occupiedLabelRects.push(rect);
    if (rect.x + rect.w + 14 > maxRightEdge) {
      maxRightEdge = Math.ceil(rect.x + rect.w + 14);
    }
  }

  const waveBandRects: WdRect[] = rows.map((_, rIdx) => ({
    x: labelW - 2,
    y: rowY[rIdx] + waveTopPad - 3,
    w: maxSteps * stepW + 4,
    h: waveH + 6,
  }));

  const placedCrossEdges: PlacedCrossEdge[] = [];
  for (const e of crossRowEdges) {
    const y1 = rowY[e.from.row] + waveTopPad + waveH / 2;
    const y2 = rowY[e.to.row] + waveTopPad + waveH / 2;
    const dirX = Math.sign(e.to.x - e.from.x);
    const x1 = e.from.x + dirX * 1.5;
    const x2 = e.to.x - dirX * 2.5;
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    const isCurved = e.op.includes("~");
    const isBidi = e.op.startsWith("<");

    let labelBox: WdRect | undefined;
    let anchorPt: { x: number; y: number } | undefined;

    if (e.label) {
      const boxW = Math.max(28, Math.round(measureVisualCols(e.label) * 6.8 + 16));
      const boxH = 20;
      const upper = Math.min(e.from.row, e.to.row);
      const lower = Math.max(e.from.row, e.to.row);
      const gapTop = rowY[upper] + waveTopPad + waveH + 4;
      const gapBot = rowY[lower] + waveTopPad - 4;
      const gapMidY = (gapTop + gapBot) / 2;

      const candidates: Array<{ cx: number; cy: number; anchor: { x: number; y: number } }> = [];
      const sampleTs = [0.5, 0.64, 0.36, 0.78, 0.22];
      for (const t of sampleTs) {
        const pt = sampleCrossEdge(x1, y1, x2, y2, mx, isCurved, t);
        candidates.push({ cx: pt.x, cy: pt.y, anchor: pt });
        candidates.push({ cx: pt.x, cy: pt.y - 16, anchor: pt });
        candidates.push({ cx: pt.x, cy: pt.y + 16, anchor: pt });
        candidates.push({ cx: pt.x + boxW / 2 + 12, cy: pt.y, anchor: pt });
        candidates.push({ cx: pt.x - boxW / 2 - 12, cy: pt.y, anchor: pt });
      }
      // Clean corridor candidates centered in the inter-row whitespace band
      if (gapBot - gapTop >= boxH + 4) {
        const midCurvePt = sampleCrossEdge(x1, y1, x2, y2, mx, isCurved, 0.5);
        const rightX = Math.max(x1, x2);
        const leftX = Math.min(x1, x2);
        for (const cx of [
          mx,
          mx + boxW * 0.35,
          rightX + boxW * 0.25,
          mx - boxW * 0.35,
          leftX - boxW * 0.25,
          rightX + boxW / 2 + 10,
        ]) {
          candidates.push({ cx, cy: gapTop + boxH / 2 + 3, anchor: midCurvePt });
          candidates.push({ cx, cy: gapMidY, anchor: midCurvePt });
          candidates.push({ cx, cy: gapBot - boxH / 2 - 3, anchor: midCurvePt });
        }
      }

      let bestRect: WdRect | null = null;
      let bestAnchor = { x: mx, y: my };
      let bestScore = Number.POSITIVE_INFINITY;

      for (const cand of candidates) {
        const rx = cand.cx - boxW / 2;
        const ry = cand.cy - boxH / 2;
        const rect: WdRect = { x: rx, y: ry, w: boxW, h: boxH };
        let score = 0;

        if (ry < plotTop + 2 || ry + boxH > plotBottom - 2) {
          score += 9000;
        }
        if (rx < labelW + 4) {
          score += 9000 + (labelW + 4 - rx) * 20;
        }
        const rightOver = rx + boxW - (baseWidth - 10);
        if (rightOver > 0) {
          score += rightOver <= 120 ? 120 + rightOver * 1.5 : 5000 + rightOver * 20;
        }

        for (const occ of occupiedLabelRects) {
          const area = wdRectOverlapArea(rect, occ, 5);
          if (area > 0) {
            score += 20000 + area * 5;
          }
        }
        for (const band of waveBandRects) {
          const area = wdRectOverlapArea(rect, band, 2);
          if (area > 0) {
            score += 3000 + area * 3;
          }
        }

        const dist = Math.hypot(cand.cx - cand.anchor.x, cand.cy - cand.anchor.y);
        score += dist * 0.6;
        // Gentle preference for keeping label close to the curve midpoint
        score += Math.hypot(cand.cx - mx, cand.cy - my) * 0.2;

        if (score < bestScore) {
          bestScore = score;
          bestRect = rect;
          bestAnchor = cand.anchor;
        }
      }

      if (bestRect) {
        labelBox = bestRect;
        anchorPt = bestAnchor;
        occupiedLabelRects.push(bestRect);
        if (bestRect.x + bestRect.w + 16 > maxRightEdge) {
          maxRightEdge = Math.ceil(bestRect.x + bestRect.w + 16);
        }
      }
    }

    placedCrossEdges.push({
      edge: e,
      x1,
      y1,
      x2,
      y2,
      mx,
      my,
      isCurved,
      isBidi,
      labelBox,
      anchorPt,
    });
  }

  const width = maxRightEdge;
  const height = Math.round(plotBottom + footTickH + footTextH + bottomPad);

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" class="emde-wavedrom-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`
  );
  parts.push(
    `<defs>` +
      `<pattern id="${hatchId}" width="6" height="6" patternTransform="rotate(45 0 0)" patternUnits="userSpaceOnUse">` +
      `<line x1="0" y1="0" x2="0" y2="6" stroke="var(--emde-wd-undef-hatch)" stroke-width="1.5"/>` +
      `</pattern>` +
      `<marker id="${arrRId}" markerWidth="6" markerHeight="6" refX="5.2" refY="3" orient="auto">` +
      `<path d="M0.6,0.7 L5.5,3 L0.6,5.3" fill="none" stroke="var(--emde-wd-dim-line)" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>` +
      `</marker>` +
      `<marker id="${arrLId}" markerWidth="6" markerHeight="6" refX="0.8" refY="3" orient="auto">` +
      `<path d="M5.4,0.7 L0.5,3 L5.4,5.3" fill="none" stroke="var(--emde-wd-dim-line)" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>` +
      `</marker>` +
      `</defs>`
  );

  // Clean left-aligned title header bar
  if (hasHeadText && doc.head?.text) {
    parts.push(
      `<text x="16" y="23" class="emde-wd-title">${escXml(doc.head.text)}</text>`
    );
    parts.push(
      `<line x1="0" y1="${titleBarH}" x2="${width}" y2="${titleBarH}" stroke="var(--emde-wd-rail-border)" stroke-width="1"/>`
    );
  }

  // Head tick / tock ruler
  if (hasHeadTick) {
    const tickY = titleBarH + 15;
    if (typeof doc.head?.tick === "number") {
      for (let t = 0; t <= maxSteps; t++) {
        parts.push(
          `<text x="${labelW + t * stepW}" y="${tickY}" text-anchor="middle" class="emde-wd-tick">${doc.head.tick + t}</text>`
        );
      }
    } else if (typeof doc.head?.tock === "number") {
      for (let t = 0; t < maxSteps; t++) {
        parts.push(
          `<text x="${labelW + (t + 0.5) * stepW}" y="${tickY}" text-anchor="middle" class="emde-wd-tick">${doc.head.tock + t}</text>`
        );
      }
    }
  }

  // Subtle vertical hairline separator between signal names and waveform plot
  parts.push(
    `<line x1="${labelW - 2}" y1="${titleBarH}" x2="${labelW - 2}" y2="${plotBottom}" stroke="var(--emde-wd-rail-border)" stroke-width="1"/>`
  );

  // Alternating subtle row tracks & horizontal hairlines
  for (let i = 0; i < rows.length; i++) {
    const y0 = rowY[i];
    if (i % 2 === 1) {
      parts.push(
        `<rect x="${labelW - 1}" y="${y0}" width="${width - labelW + 1}" height="${rowH}" fill="var(--emde-wd-row-alt)"/>`
      );
    }
    if (i > 0) {
      parts.push(
        `<line x1="0" y1="${y0 - rowExtraTop[i]}" x2="${width}" y2="${y0 - rowExtraTop[i]}" stroke="var(--emde-wd-row-divider)" stroke-width="1"/>`
      );
    }
  }

  // Vertical clock grid lines
  for (let t = 0; t <= maxSteps; t++) {
    const gx = labelW + t * stepW;
    parts.push(
      `<line x1="${gx}" y1="${plotTop + 2}" x2="${gx}" y2="${plotBottom}" stroke="var(--emde-wd-grid)" stroke-dasharray="2 3" stroke-width="1"/>`
    );
  }

  // Interactive hover vertical alignment cursor group (hidden by default; controlled via pointermove)
  parts.push(
    `<g class="emde-wd-cursor" style="display:none;pointer-events:none">` +
      `<rect class="emde-wd-cursor-band" x="${labelW}" y="${plotTop + 1}" width="${stepW}" height="${Math.max(1, plotBottom - plotTop - 1)}" fill="var(--emde-wd-cursor-band)"/>` +
      `<line class="emde-wd-cursor-line" x1="${labelW}" y1="${plotTop + 1}" x2="${labelW}" y2="${plotBottom}" stroke="var(--emde-wd-cursor-line)" stroke-width="1.2"/>` +
      `</g>`
  );

  // Render each signal lane
  rows.forEach((row, rIdx) => {
    const y0 = rowY[rIdx];
    const yHi = y0 + waveTopPad;
    const yLo = yHi + waveH;
    const yMid = (yHi + yLo) / 2;

    if (row.item.name) {
      parts.push(
        `<text x="${labelW - 12}" y="${yMid + 4}" text-anchor="end" class="emde-wd-label">${escXml(row.item.name)}</text>`
      );
    }

    const wave = row.item.wave ?? "";
    if (!wave) return;

    const period = Math.max(1, Number(row.item.period) || 1);
    const cellW = stepW * period;
    const segs = rowSegments[rIdx];
    const counterMode = isCounterSequenceWave(wave);

    const sigStroke = "var(--emde-wd-sig-stroke)";
    const sigFill = "var(--emde-wd-sig-fill)";
    let prevY: number | null = null;
    const bevel = Math.min(5.5, cellW * 0.14);

    for (const seg of segs) {
      const x0 = labelW + seg.start * cellW;
      const segW = seg.span * cellW;
      const x1 = x0 + segW;
      const c = seg.ch;

      if (c === "p" || c === "P" || c === "n" || c === "N") {
        const risingFirst = c === "p" || c === "P";
        const hasArrow = c === "P" || c === "N";
        const firstY = risingFirst ? yHi : yLo;
        const secondY = risingFirst ? yLo : yHi;
        let d = "";
        for (let step = 0; step < seg.span; step++) {
          const sx = x0 + step * cellW;
          const sm = sx + cellW / 2;
          const se = sx + cellW;
          const hiX = risingFirst ? sx : sm;
          parts.push(
            `<rect x="${hiX}" y="${yHi}" width="${cellW / 2}" height="${waveH}" fill="${sigFill}"/>`
          );
          if (step === 0) {
            if (prevY !== null && prevY !== firstY) {
              d += `M ${sx} ${prevY} L ${sx} ${firstY}`;
            } else {
              d += `M ${sx} ${secondY} L ${sx} ${firstY}`;
            }
          } else {
            d += ` L ${sx} ${firstY}`;
          }
          d += ` L ${sm} ${firstY} L ${sm} ${secondY} L ${se} ${secondY}`;
          if (hasArrow) {
            const ay = yMid;
            const tip = risingFirst ? ay - 4 : ay + 4;
            const base = risingFirst ? ay + 3 : ay - 3;
            parts.push(
              `<polygon points="${sx},${tip} ${sx - 3},${base} ${sx + 3},${base}" fill="${sigStroke}"/>`
            );
          }
        }
        parts.push(
          `<path d="${d}" fill="none" stroke="${sigStroke}" stroke-width="1.65" stroke-linejoin="round"/>`
        );
        prevY = secondY;
      } else if (c === "0" || c === "l" || c === "L" || c === "d") {
        let d =
          prevY !== null && prevY !== yLo
            ? `M ${x0} ${prevY} L ${x0 + 2} ${yLo}`
            : `M ${x0} ${yLo}`;
        d += ` L ${x1} ${yLo}`;
        parts.push(
          `<path d="${d}" fill="none" stroke="${sigStroke}" stroke-width="1.65" stroke-linejoin="round"/>`
        );
        prevY = yLo;
      } else if (c === "1" || c === "h" || c === "H" || c === "u") {
        parts.push(
          `<rect x="${x0 + 1}" y="${yHi}" width="${Math.max(0, segW - 1)}" height="${waveH}" fill="${sigFill}"/>`
        );
        let d =
          prevY !== null && prevY !== yHi
            ? `M ${x0} ${prevY} L ${x0 + 2} ${yHi}`
            : `M ${x0} ${yHi}`;
        d += ` L ${x1} ${yHi}`;
        parts.push(
          `<path d="${d}" fill="none" stroke="${sigStroke}" stroke-width="1.65" stroke-linejoin="round"/>`
        );
        prevY = yHi;
      } else if (c === "z") {
        let d =
          prevY !== null && prevY !== yMid
            ? `M ${x0} ${prevY} L ${x0 + bevel} ${yMid}`
            : `M ${x0} ${yMid}`;
        d += ` L ${x1} ${yMid}`;
        parts.push(
          `<path d="${d}" fill="none" stroke="var(--emde-fg-muted)" stroke-dasharray="4 3" stroke-width="1.45"/>`
        );
        prevY = yMid;
      } else if (c === "x" || "=23456789".includes(c)) {
        const isUndef = c === "x";
        let fill: string;
        let stroke: string;
        if (isUndef) {
          fill = `url(#${hatchId})`;
          stroke = "var(--emde-wd-undef-stroke)";
        } else if (counterMode) {
          fill = busFillToken(0);
          stroke = busStrokeToken(0);
        } else {
          const toneIdx = c === "=" || c === "2" ? 0 : Number(c) - 2;
          fill = busFillToken(toneIdx);
          stroke = busStrokeToken(toneIdx);
        }
        // Smooth transition connector when stepping from a 0/1 rail into a bus diamond
        if (prevY !== null && prevY !== yMid) {
          parts.push(
            `<line x1="${x0}" y1="${prevY}" x2="${x0}" y2="${yMid}" stroke="${sigStroke}" stroke-width="1.4" stroke-opacity="0.55"/>`
          );
        }
        const poly = `${x0},${yMid} ${x0 + bevel},${yHi} ${x1 - bevel},${yHi} ${x1},${yMid} ${x1 - bevel},${yLo} ${x0 + bevel},${yLo}`;
        parts.push(
          `<polygon points="${poly}" fill="${fill}" stroke="${stroke}" stroke-width="1.25" stroke-linejoin="round"/>`
        );
        if (!isUndef && seg.label) {
          const compact = measureVisualCols(seg.label) * 6.8 > segW - 10;
          parts.push(
            `<text x="${x0 + segW / 2}" y="${yMid + 4}" text-anchor="middle" class="${compact ? "emde-wd-data is-compact" : "emde-wd-data"}">${escXml(seg.label)}</text>`
          );
        }
        prevY = yMid;
      } else if (c === "|") {
        const cx = x0 + segW / 2;
        parts.push(
          `<path d="M ${cx - 4} ${yHi - 2} C ${cx - 8} ${yMid} ${cx} ${yMid} ${cx - 4} ${yLo + 2} M ${cx + 2} ${yHi - 2} C ${cx - 2} ${yMid} ${cx + 6} ${yMid} ${cx + 2} ${yLo + 2}" fill="none" stroke="var(--emde-fg-muted)" stroke-width="1.4"/>`
        );
      }
    }
  });

  // Render stacked same-row engineering dimension callouts (lightweight ruler + clean text above line)
  for (const dim of sameRowDims) {
    const waveTopY = rowY[dim.row] + waveTopPad;
    const barY = waveTopY - 10 - dim.lane * DIM_LANE_H;
    const xL = dim.xL;
    const xR = dim.xR;
    const mid = (xL + xR) / 2;

    // Witness tick lines dropping cleanly to exact transition edges
    parts.push(
      `<line x1="${xL}" y1="${barY - 3}" x2="${xL}" y2="${waveTopY - 2}" stroke="var(--emde-wd-dim-witness)" stroke-dasharray="2 2" stroke-width="1"/>`
    );
    parts.push(
      `<line x1="${xR}" y1="${barY - 3}" x2="${xR}" y2="${waveTopY - 2}" stroke="var(--emde-wd-dim-witness)" stroke-dasharray="2 2" stroke-width="1"/>`
    );

    // Always draw crisp double-headed ruler bar beneath the label so span endpoints stay unmistakable
    parts.push(
      `<line x1="${xL + 2}" y1="${barY}" x2="${xR - 2}" y2="${barY}" stroke="var(--emde-wd-dim-line)" stroke-width="1.2" marker-start="url(#${arrLId})" marker-end="url(#${arrRId})"/>`
    );

    if (dim.label) {
      const boxW = Math.max(24, dim.lblW);
      const textY = barY - 6;
      // Subtle canvas-matched halo behind text so dashed grid lines stay crisp and never strike through glyphs
      parts.push(
        `<rect x="${mid - boxW / 2}" y="${textY - 11.5}" width="${boxW}" height="15" rx="3" fill="var(--emde-bg-code)" fill-opacity="0.92"/>`
      );
      parts.push(
        `<text x="${mid}" y="${textY}" text-anchor="middle" data-edge-kind="dim" class="emde-wd-edge-lbl">${escXml(dim.label)}</text>`
      );
    }
  }

  // Render collision-free cross-row causal edges and soft callout tags
  for (const item of placedCrossEdges) {
    const { edge: e, x1, y1, x2, y2, mx, isCurved, isBidi, labelBox, anchorPt } = item;
    const pathD = isCurved
      ? `M ${x1} ${y1} C ${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`
      : `M ${x1} ${y1} L ${x2} ${y2}`;
    const startMarker = isBidi ? ` marker-start="url(#${arrLId})"` : "";
    parts.push(
      `<path d="${pathD}" fill="none" stroke="var(--emde-wd-dim-line)" stroke-width="1.3" stroke-opacity="0.9"${startMarker} marker-end="url(#${arrRId})"/>`
    );

    if (e.label && labelBox) {
      const lcx = labelBox.x + labelBox.w / 2;
      const lcy = labelBox.y + labelBox.h / 2;
      if (anchorPt && Math.hypot(lcx - anchorPt.x, lcy - anchorPt.y) > 18) {
        const edgeX = Math.max(labelBox.x, Math.min(labelBox.x + labelBox.w, anchorPt.x));
        const edgeY = Math.max(labelBox.y, Math.min(labelBox.y + labelBox.h, anchorPt.y));
        parts.push(
          `<line x1="${anchorPt.x.toFixed(1)}" y1="${anchorPt.y.toFixed(1)}" x2="${edgeX.toFixed(1)}" y2="${edgeY.toFixed(1)}" stroke="var(--emde-wd-dim-witness)" stroke-dasharray="2 2" stroke-width="1"/>`
        );
      }
      parts.push(
        `<rect x="${labelBox.x.toFixed(1)}" y="${labelBox.y.toFixed(1)}" width="${labelBox.w}" height="${labelBox.h}" rx="5" fill="var(--emde-wd-dim-pill-bg)" stroke="var(--emde-wd-dim-pill-border)" stroke-width="1"/>`
      );
      parts.push(
        `<text x="${lcx.toFixed(1)}" y="${(lcy + 4).toFixed(1)}" text-anchor="middle" data-edge-kind="causal" class="emde-wd-edge-lbl">${escXml(e.label)}</text>`
      );
    }
  }

  // Foot ticks & caption band
  if (hasFootTick && typeof doc.foot?.tick === "number") {
    for (let t = 0; t <= maxSteps; t++) {
      parts.push(
        `<text x="${labelW + t * stepW}" y="${plotBottom + 14}" text-anchor="middle" class="emde-wd-tick">${doc.foot.tick + t}</text>`
      );
    }
  } else if (hasFootTick && typeof doc.foot?.tock === "number") {
    for (let t = 0; t < maxSteps; t++) {
      parts.push(
        `<text x="${labelW + (t + 0.5) * stepW}" y="${plotBottom + 14}" text-anchor="middle" class="emde-wd-tick">${doc.foot.tock + t}</text>`
      );
    }
  }
  if (hasFootText && doc.foot?.text) {
    const footTop = plotBottom + footTickH;
    parts.push(
      `<line x1="0" y1="${footTop}" x2="${width}" y2="${footTop}" stroke="var(--emde-wd-row-divider)" stroke-width="1"/>`
    );
    parts.push(
      `<text x="16" y="${footTop + 19}" class="emde-wd-foot">${escXml(doc.foot.text)}</text>`
    );
  }

  parts.push("</svg>");
  return {
    svg: parts.join(""),
    width,
    height,
    title: doc.head?.text,
    plot: {
      labelW,
      stepW,
      steps: maxSteps,
      topY: plotTop + 1,
      bottomY: plotBottom,
    },
  };
}

/**
 * Backward-compatible SVG string renderer (used by offline export & unit tests).
 */
export function renderWaveDromSvg(rawCode: string): string {
  return renderWaveDromDiagram(rawCode).svg;
}

/**
 * Mounts an interactive WaveDrom canvas (anti-shrink readable floor, horizontal drag-to-pan
 * with edge fades, and smooth hover vertical alignment crosshair cursor) into `hostEl`.
 * Returns a cleanup disposer for ResizeObserver and pointer listeners.
 */
export function mountInteractiveWaveDrom(
  hostEl: HTMLElement,
  diagram: RenderedWaveDrom,
  onDoubleClickToSource?: () => void
): () => void {
  const cleanups: Array<() => void> = [];
  let suppressNextDblClick = false;

  const box = document.createElement("div");
  box.className = "emde-wavedrom-host";
  box.setAttribute("data-testid", "emde-wavedrom-viewer");

  if (onDoubleClickToSource) {
    const onDblClick = (e: MouseEvent) => {
      if (suppressNextDblClick) {
        suppressNextDblClick = false;
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onDoubleClickToSource();
    };
    box.addEventListener("dblclick", onDblClick);
    cleanups.push(() => box.removeEventListener("dblclick", onDblClick));
  }

  const viewport = document.createElement("div");
  viewport.className = "emde-wavedrom-viewport";

  const canvas = document.createElement("div");
  canvas.className = "emde-wavedrom-canvas";

  const parsed = new DOMParser().parseFromString(diagram.svg, "image/svg+xml");
  const svgRoot = parsed.documentElement;
  if (!svgRoot || svgRoot.tagName.toLowerCase() !== "svg") {
    throw new Error("生成的 WaveDrom SVG 结构无效");
  }
  const svgEl = document.importNode(svgRoot, true) as unknown as SVGSVGElement;
  canvas.appendChild(svgEl);
  viewport.appendChild(canvas);
  box.appendChild(viewport);

  const fadeLeft = document.createElement("div");
  fadeLeft.className = "emde-wavedrom-fade emde-wavedrom-fade-left";
  fadeLeft.setAttribute("aria-hidden", "true");
  box.appendChild(fadeLeft);

  const fadeRight = document.createElement("div");
  fadeRight.className = "emde-wavedrom-fade emde-wavedrom-fade-right";
  fadeRight.setAttribute("aria-hidden", "true");
  box.appendChild(fadeRight);

  const cursorGroup = svgEl.querySelector(".emde-wd-cursor") as SVGGElement | null;
  const cursorBand = svgEl.querySelector(".emde-wd-cursor-band") as SVGRectElement | null;
  const cursorLine = svgEl.querySelector(".emde-wd-cursor-line") as SVGLineElement | null;

  const hideCursor = () => {
    if (cursorGroup) cursorGroup.style.display = "none";
  };

  const syncFades = () => {
    const maxScroll = viewport.scrollWidth - viewport.clientWidth;
    const isScrollable = maxScroll > 2;
    box.classList.toggle("is-scrollable", isScrollable);
    box.classList.toggle("has-fade-left", isScrollable && viewport.scrollLeft > 4);
    box.classList.toggle("has-fade-right", isScrollable && viewport.scrollLeft < maxScroll - 4);
  };

  const syncSize = () => {
    const innerW = viewport.clientWidth > 40 ? viewport.clientWidth - 20 : 760;
    const sized = computeWaveDromDisplaySize(diagram.width, diagram.height, innerW);
    svgEl.setAttribute("width", String(sized.width));
    svgEl.setAttribute("height", String(sized.height));
    box.classList.toggle("is-scrollable", sized.scrollable);
    syncFades();
  };

  let dragState: { pointerId: number; startX: number; startScroll: number; moved: boolean } | null =
    null;

  const updateHoverCursor = (clientX: number) => {
    const plot = diagram.plot;
    if (!plot || !cursorGroup || !cursorBand || !cursorLine || dragState) return;
    const rect = svgEl.getBoundingClientRect();
    if (rect.width <= 0) return;
    const vx = ((clientX - rect.left) / rect.width) * diagram.width;
    const plotEnd = plot.labelW + plot.steps * plot.stepW;
    if (vx < plot.labelW - 2 || vx > plotEnd + 2) {
      hideCursor();
      return;
    }
    const clampedX = Math.max(plot.labelW, Math.min(plotEnd, vx));
    const rawStep = Math.floor((clampedX - plot.labelW) / plot.stepW);
    const stepIdx = Math.max(0, Math.min(plot.steps - 1, rawStep));
    const bandX = plot.labelW + stepIdx * plot.stepW;

    // Gentle magnetic snap to tick edges (within 6 viewBox units) like Saleae Logic 2
    const nearestTickIdx = Math.round((clampedX - plot.labelW) / plot.stepW);
    const nearestTickX = plot.labelW + nearestTickIdx * plot.stepW;
    const lineX = Math.abs(clampedX - nearestTickX) <= 6 ? nearestTickX : clampedX;

    cursorBand.setAttribute("x", String(bandX));
    cursorLine.setAttribute("x1", String(lineX.toFixed(1)));
    cursorLine.setAttribute("x2", String(lineX.toFixed(1)));
    cursorGroup.style.display = "";
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || !box.classList.contains("is-scrollable")) return;
    dragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startScroll: viewport.scrollLeft,
      moved: false,
    };
    hideCursor();
    viewport.setPointerCapture(e.pointerId);
    box.classList.add("is-dragging");
  };

  const onPointerMove = (e: PointerEvent) => {
    if (dragState && e.pointerId === dragState.pointerId) {
      const dx = e.clientX - dragState.startX;
      if (!dragState.moved && Math.abs(dx) >= 4) {
        dragState.moved = true;
      }
      if (dragState.moved) {
        viewport.scrollLeft = dragState.startScroll - dx;
        syncFades();
      }
      return;
    }
    updateHoverCursor(e.clientX);
  };

  const finishDrag = (e: PointerEvent) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    if (viewport.hasPointerCapture(e.pointerId)) {
      viewport.releasePointerCapture(e.pointerId);
    }
    if (dragState.moved) {
      suppressNextDblClick = true;
    }
    dragState = null;
    box.classList.remove("is-dragging");
  };

  viewport.addEventListener("scroll", syncFades, { passive: true });
  viewport.addEventListener("pointerdown", onPointerDown);
  viewport.addEventListener("pointermove", onPointerMove);
  viewport.addEventListener("pointerup", finishDrag);
  viewport.addEventListener("pointercancel", finishDrag);
  viewport.addEventListener("pointerleave", hideCursor);
  cleanups.push(() => {
    viewport.removeEventListener("scroll", syncFades);
    viewport.removeEventListener("pointerdown", onPointerDown);
    viewport.removeEventListener("pointermove", onPointerMove);
    viewport.removeEventListener("pointerup", finishDrag);
    viewport.removeEventListener("pointercancel", finishDrag);
    viewport.removeEventListener("pointerleave", hideCursor);
  });

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => syncSize());
    ro.observe(viewport);
    cleanups.push(() => ro.disconnect());
  }

  hostEl.textContent = "";
  hostEl.appendChild(box);
  syncSize();

  return () => {
    for (const fn of cleanups) fn();
    box.remove();
  };
}
