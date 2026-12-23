import type {
  F8HighlightEntry,
  MacroEvalResult,
  SymbolLocation,
  SymbolPeekInfo,
} from "@/types/emde";
import { EMDE_COPY_DISMISS_MS, EMDE_POPOVER_EXIT_MS } from "@/utils/motion";
import {
  ICON_COPY_12,
  ICON_COPY_13,
  ICON_LOCATE_13,
  ICON_PIN_12,
  copyWithInlineFeedback,
} from "@/utils/icons";
import {
  registerDashboard,
  notifyPassivePopoverVisible,
  onDismissPassivePopovers,
} from "@/utils/overlayBus";
import {
  getActiveTabPopoverKey,
  registerPinnedPopover,
} from "@/utils/tabPopoverStore";
import {
  NUMERIC_CARD_COPY_OFFSET_X,
  computePointerAlignedLeft,
  type PointerPoint,
} from "@/utils/popoverPosition";
import { renderHighlightedCodeInto } from "@/utils/syntaxHighlight";
import { F8_PALETTE_SIZE } from "./f8Highlight";

export interface Ieee754Info {
  f32Bits: number;
  f32Hex: string;
  f32Sign: 0 | 1;
  f32Exp: number;
  f32UnbiasedExp: number;
  f32MantissaHex: string;
  f32Exact: number;
  f64Hex: string;
}

export interface FormattedRadices {
  bitWidth: number;
  hex: string;
  decUnsigned: string;
  decSigned32: string | null;
  binGrouped: string;
  ascii: string | null;
  isFloat?: boolean;
  floatValue?: number;
  decFormatted?: string;
  scientific?: string | null;
  ieee754?: Ieee754Info | null;
  exactIntHex?: string | null;
}

export interface ParsedNumber extends FormattedRadices {
  raw: string;
  inputBase: "HEX" | "BIN" | "OCT" | "DEC" | "FLT" | "SCI";
  value: bigint;
  preferredBitWidth?: number;
  preferredHexDigits?: number;
  preferredBinBits?: number;
}

export interface FormatRadixOptions {
  preferredBitWidth?: number;
  preferredHexDigits?: number;
  preferredBinBits?: number;
}

export interface AnchorBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const SUP_TO_ASCII: Record<string, string> = {
  "⁰": "0",
  "¹": "1",
  "²": "2",
  "³": "3",
  "⁴": "4",
  "⁵": "5",
  "⁶": "6",
  "⁷": "7",
  "⁸": "8",
  "⁹": "9",
  "⁺": "+",
  "⁻": "-",
  "−": "-",
};

const ASCII_TO_SUP: Record<string, string> = {
  "0": "⁰",
  "1": "¹",
  "2": "²",
  "3": "³",
  "4": "⁴",
  "5": "⁵",
  "6": "⁶",
  "7": "⁷",
  "8": "⁸",
  "9": "⁹",
  "-": "⁻",
};

const SI_PREFIXES: Array<[number, string]> = [
  [1e12, "T"],
  [1e9, "G"],
  [1e6, "M"],
  [1e3, "k"],
  [1e-3, "m"],
  [1e-6, "μ"],
  [1e-9, "n"],
  [1e-12, "p"],
];

export function encodeSuperscriptInt(n: number): string {
  return String(n).replace(/[-0-9]/g, (ch) => ASCII_TO_SUP[ch] ?? ch);
}

function decodeSuperscriptStr(raw: string): string {
  return raw.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻−]/g, (ch) => SUP_TO_ASCII[ch] ?? ch);
}

export function formatSiPrefix(val: number): string | null {
  if (!Number.isFinite(val) || val === 0) return null;
  const abs = Math.abs(val);
  if (abs >= 1 && abs < 1e3) return null;
  for (const [scale, sym] of SI_PREFIXES) {
    if (abs >= scale && abs < scale * 1000) {
      const scaled = val / scale;
      const clean = Number.parseFloat(scaled.toPrecision(6)).toString();
      return `${clean} ${sym}`;
    }
  }
  return null;
}

export function formatScientificReadout(val: number, alwaysShow: boolean): string | null {
  if (!Number.isFinite(val) || val === 0) return null;
  const abs = Math.abs(val);
  if (!alwaysShow && abs >= 1 && abs < 1000) return null;
  const expStr = val.toExponential();
  const [mantRaw, expRaw] = expStr.split("e");
  const mant = mantRaw.includes(".") ? mantRaw.replace(/\.?0+$/, "") : mantRaw;
  const exp = Number.parseInt(expRaw, 10);
  const sci = `${mant} × 10${encodeSuperscriptInt(exp)}`;
  const si = formatSiPrefix(val);
  return si ? `${sci} · ${si}` : sci;
}

export function formatCleanFloatDecimal(val: number): string {
  if (!Number.isFinite(val)) return String(val);
  if (val === 0) return Object.is(val, -0) ? "-0" : "0";
  const abs = Math.abs(val);
  if (abs >= 1e-9 && abs < 1e15) {
    const exp = Math.floor(Math.log10(abs));
    const decimals = Math.max(0, Math.min(14, 12 - exp));
    const rounded = Number.parseFloat(val.toPrecision(12));
    const fixed = rounded.toFixed(decimals);
    return fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed;
  }
  return val.toString();
}

export function computeIeee754(val: number): Ieee754Info {
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  dv.setFloat32(0, val, false);
  const f32Bits = dv.getUint32(0, false);
  const f32Exact = dv.getFloat32(0, false);
  const f32Sign = ((f32Bits >>> 31) & 1) as 0 | 1;
  const f32Exp = (f32Bits >>> 23) & 0xff;
  const f32UnbiasedExp = f32Exp === 0 ? -126 : f32Exp - 127;
  const f32MantissaHex = `0x${(f32Bits & 0x7fffff).toString(16).toUpperCase().padStart(6, "0")}`;
  const f32Hex = `0x${f32Bits.toString(16).toUpperCase().padStart(8, "0")}`;

  dv.setFloat64(0, val, false);
  const hi = dv.getUint32(0, false).toString(16).toUpperCase().padStart(8, "0");
  const lo = dv.getUint32(4, false).toString(16).toUpperCase().padStart(8, "0");
  return {
    f32Bits,
    f32Hex,
    f32Sign,
    f32Exp,
    f32UnbiasedExp,
    f32MantissaHex,
    f32Exact,
    f64Hex: `0x${hi}${lo}`,
  };
}

export function decodeIeee754F32Bits(bits32: number): number {
  const buf = new ArrayBuffer(4);
  const dv = new DataView(buf);
  dv.setUint32(0, bits32 >>> 0, false);
  return dv.getFloat32(0, false);
}

function evalExactDecimalSciToBigInt(
  signNeg: boolean,
  intPart: string,
  fracPart: string,
  exp: number
): bigint | null {
  const cleanInt = intPart.replace(/^0+/, "");
  const cleanFrac = fracPart.replace(/0+$/, "");
  if (!cleanInt && !cleanFrac) return 0n;
  const shift = exp - cleanFrac.length;
  if (shift < 0 || shift > 20) return null;
  const digits = `${cleanInt}${cleanFrac}${"0".repeat(shift)}`.replace(/^0+/, "") || "0";
  if (digits.length > 20) return null;
  try {
    const abs = BigInt(digits);
    if (abs > 0xffffffffffffffffn) return null;
    if (signNeg && abs > 0x8000000000000000n) return null;
    return signNeg ? -abs : abs;
  } catch {
    return null;
  }
}

const NUMBER_TOKEN_RE =
  /(?<![A-Za-z0-9_.])([+-]?(?:0[xX][0-9a-fA-F_']+|0[bB][01_']+|0[oO][0-7_']+|(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*[×xX*·]\s*)?10(?:\^[+-−]?\d+|[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)|(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?[eE][+-]?\d+[fFlL]?|(?:\d{1,3}(?:,\d{3})+|\d+)\.\d+[fFlL]?|\d{1,3}(?:,\d{3})+(?!\d)|0[0-7_']+|[0-9][0-9_']*)[uUlL]*)(?![A-Za-z0-9_]|\.\d)/g;

const ICON_HIGHLIGHTER_13 = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg>`;

export type RadixKind = "hex" | "dec" | "bin" | "i32" | "ascii" | "sci" | "f32" | "f64";

export function inferNumericFormatOptions(raw?: string | null): FormatRadixOptions | undefined {
  if (!raw) return undefined;
  let cleaned = raw.trim();
  while (cleaned.startsWith("(") && cleaned.endsWith(")")) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  const parsed = parseNumericLiteral(cleaned);
  if (!parsed) return undefined;
  return {
    preferredBitWidth: parsed.preferredBitWidth,
    preferredHexDigits: parsed.preferredHexDigits,
    preferredBinBits: parsed.preferredBinBits,
  };
}

export function formatBitMaskHint(value: bigint, isBitmaskContext: boolean): string | null {
  if (!isBitmaskContext || value <= 0n) return null;
  let lo = 0;
  let tmp = value;
  while ((tmp & 1n) === 0n) {
    tmp >>= 1n;
    lo += 1;
  }
  if (tmp === 1n) {
    return `bit[${lo}]`;
  }
  if ((tmp & (tmp + 1n)) === 0n) {
    const hi = lo + tmp.toString(2).length - 1;
    if (hi > lo) {
      return `bits[${hi}:${lo}]`;
    }
  }
  return null;
}

export function buildNumericLiteralPeek(parsed: ParsedNumber): SymbolPeekInfo {
  if (parsed.isFloat && parsed.ieee754) {
    const info754 = parsed.ieee754;
    const val = parsed.floatValue ?? 0;
    const metaRight =
      val === 0
        ? `S=${info754.f32Sign} · ±0`
        : info754.f32Exp === 0xff
        ? Number.isNaN(val)
          ? "NaN"
          : `${info754.f32Sign ? "-" : "+"}Inf`
        : `S=${info754.f32Sign} · 2${encodeSuperscriptInt(info754.f32UnbiasedExp)}`;
    return {
      kind: "number",
      signature: "",
      scopeLabel: "f32 · IEEE 754",
      metaRight,
      metaTone: "accent",
      subType: null,
      docComment: null,
      numericValue: Number.isFinite(val) ? val : null,
      numericRaw: parsed.raw,
    };
  }
  const isMaskLiteral = parsed.inputBase === "HEX" || parsed.inputBase === "BIN";
  const bitHint = formatBitMaskHint(parsed.value, isMaskLiteral);
  return {
    kind: "number",
    signature: "",
    scopeLabel: `${parsed.bitWidth}-bit`,
    metaRight: bitHint,
    metaTone: bitHint ? "accent" : null,
    subType: null,
    docComment: null,
    numericValue:
      parsed.value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      parsed.value <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(parsed.value)
        : null,
    numericRaw: parsed.raw,
  };
}

export function resolvePeekRadices(info: SymbolPeekInfo): FormattedRadices | null {
  if (info.numericRaw) {
    let cleaned = info.numericRaw.trim();
    while (cleaned.startsWith("(") && cleaned.endsWith(")")) {
      cleaned = cleaned.slice(1, -1).trim();
    }
    const parsedRaw = parseNumericLiteral(cleaned);
    if (parsedRaw) {
      if (parsedRaw.isFloat) {
        return parsedRaw;
      }
      if (
        info.numericValue === null ||
        info.numericValue === undefined ||
        parsedRaw.value === BigInt(Math.trunc(info.numericValue))
      ) {
        return parsedRaw;
      }
    }
  }
  if (
    info.numericValue !== null &&
    info.numericValue !== undefined &&
    Number.isFinite(info.numericValue)
  ) {
    return formatNumberRadices(
      BigInt(Math.trunc(info.numericValue)),
      inferNumericFormatOptions(info.numericRaw)
    );
  }
  return null;
}

export function formatNumberRadices(
  value: bigint,
  options?: FormatRadixOptions
): FormattedRadices {
  const negWidth = options?.preferredBitWidth && options.preferredBitWidth > 32 ? 64 : 32;
  const u = value >= 0n ? value : BigInt.asUintN(negWidth, value);
  const naturalBits = u === 0n ? 1 : u.toString(2).length;
  const effectiveBits = Math.max(naturalBits, options?.preferredBitWidth ?? 0);
  const bitWidth =
    effectiveBits <= 8 ? 8 : effectiveBits <= 16 ? 16 : effectiveBits <= 32 ? 32 : 64;

  const hexDigits = u.toString(16).toUpperCase();
  const minHexFromWidth = bitWidth <= 8 ? 2 : bitWidth <= 16 ? 4 : bitWidth <= 32 ? 8 : 8;
  const targetHexLen = Math.max(
    hexDigits.length,
    options?.preferredHexDigits ?? minHexFromWidth
  );
  const paddedHex = hexDigits.padStart(targetHexLen, "0");

  const binRaw = u.toString(2);
  const targetBinBits = Math.max(
    Math.ceil(binRaw.length / 4) * 4,
    options?.preferredBinBits ?? (bitWidth <= 32 ? bitWidth : Math.ceil(binRaw.length / 4) * 4)
  );
  const binPadLen = Math.ceil(targetBinBits / 4) * 4;
  const binGrouped = binRaw.padStart(binPadLen, "0").replace(/(.{4})(?=.)/g, "$1 ");

  const decSigned32 =
    u <= 0xffffffffn
      ? BigInt.asIntN(32, u).toString(10)
      : value < 0n
      ? value.toString(10)
      : null;

  let ascii: string | null = null;
  if (value >= 32n && value <= 126n) {
    ascii = `'${String.fromCharCode(Number(value))}'`;
  } else if (value === 0x0an) {
    ascii = "'\\n' (LF)";
  } else if (value === 0x0dn) {
    ascii = "'\\r' (CR)";
  } else if (value === 0x09n) {
    ascii = "'\\t' (TAB)";
  }

  return {
    bitWidth,
    hex: `0x${paddedHex}`,
    decUnsigned: u.toString(10),
    decSigned32: decSigned32 && decSigned32 !== u.toString(10) ? decSigned32 : null,
    binGrouped: `0b${binGrouped}`,
    ascii,
  };
}

function buildFloatParsedNumber(
  raw: string,
  val: number,
  inputBase: "FLT" | "SCI"
): ParsedNumber {
  const ieee754 = computeIeee754(val);
  const f32Radices = formatNumberRadices(BigInt(ieee754.f32Bits), {
    preferredBitWidth: 32,
    preferredHexDigits: 8,
    preferredBinBits: 32,
  });
  let exactIntHex: string | null = null;
  if (Number.isSafeInteger(val)) {
    exactIntHex = formatNumberRadices(BigInt(val)).hex;
  }
  return {
    raw,
    inputBase,
    value: BigInt(ieee754.f32Bits),
    preferredBitWidth: 32,
    preferredHexDigits: 8,
    preferredBinBits: 32,
    ...f32Radices,
    isFloat: true,
    floatValue: val,
    decFormatted: formatCleanFloatDecimal(val),
    scientific: formatScientificReadout(val, true),
    ieee754,
    exactIntHex,
  };
}

export function parseNumericLiteral(token: string): ParsedNumber | null {
  const raw = token.trim();
  if (!raw) return null;

  // 1. Scientific power-of-10 notation (`10^6`, `10^-3`, `2.5×10^-3`, `2.5 × 10⁶`, `10⁻³`)
  const pow10Match = raw.match(
    /^([+-−])?(?:((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*[×xX*·]\s*)?10(?:\^([+-−]?\d+)|([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))$/
  );
  if (pow10Match) {
    const signNeg = pow10Match[1] === "-" || pow10Match[1] === "−";
    const mantissaRaw = (pow10Match[2] || "1").replace(/,/g, "");
    const expStr = decodeSuperscriptStr(pow10Match[3] || pow10Match[4] || "");
    const exp = Number.parseInt(expStr, 10);
    if (!Number.isFinite(exp) || Math.abs(exp) > 308) return null;

    const [intPart, fracPart = ""] = mantissaRaw.split(".");
    const exactInt = evalExactDecimalSciToBigInt(signNeg, intPart, fracPart, exp);
    const numVal = Number(`${signNeg ? "-" : ""}${mantissaRaw}e${exp}`);
    if (exactInt !== null) {
      const radices = formatNumberRadices(exactInt);
      return {
        raw,
        inputBase: "SCI",
        value: exactInt,
        ...radices,
        scientific: formatScientificReadout(Number(exactInt), true),
      };
    }
    if (!Number.isFinite(numVal)) return null;
    return buildFloatParsedNumber(raw, numVal, "SCI");
  }

  // 2. Standard E-notation scientific (`1e6`, `1.5e-3`, `2.5E+9f`, `10,000e-2`)
  const eSciMatch = raw.match(
    /^([+-])?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)[eE]([+-]?\d+)[fFlL]?$/
  );
  if (eSciMatch) {
    const signNeg = eSciMatch[1] === "-";
    const mantissaRaw = eSciMatch[2].replace(/,/g, "");
    const exp = Number.parseInt(eSciMatch[3], 10);
    if (!Number.isFinite(exp) || Math.abs(exp) > 308) return null;

    const [intPart, fracPart = ""] = mantissaRaw.split(".");
    const exactInt = evalExactDecimalSciToBigInt(signNeg, intPart, fracPart, exp);
    const numVal = Number(`${signNeg ? "-" : ""}${mantissaRaw}e${exp}`);
    if (exactInt !== null) {
      const radices = formatNumberRadices(exactInt);
      return {
        raw,
        inputBase: "SCI",
        value: exactInt,
        ...radices,
        scientific: formatScientificReadout(Number(exactInt), true),
      };
    }
    if (!Number.isFinite(numVal)) return null;
    return buildFloatParsedNumber(raw, numVal, "SCI");
  }

  // 3. Decimal / floating-point literals (`10.00`, `3.14159`, `0.001`, `-12.5f`, `10,000.50`)
  const floatMatch = raw.match(/^([+-])?((?:\d{1,3}(?:,\d{3})+|\d+)\.\d+)[fFlL]?$/);
  if (floatMatch) {
    const cleaned = `${floatMatch[1] ?? ""}${floatMatch[2].replace(/,/g, "")}`;
    const numVal = Number(cleaned);
    if (!Number.isFinite(numVal)) return null;
    return buildFloatParsedNumber(raw, numVal, "FLT");
  }

  // 4. Comma-grouped thousands integer (`10,000`, `1,000,000`, `-250,000`)
  const commaIntMatch = raw.match(/^([+-])?(\d{1,3}(?:,\d{3})+)$/);
  if (commaIntMatch) {
    const signNeg = commaIntMatch[1] === "-";
    const digits = commaIntMatch[2].replace(/,/g, "");
    try {
      const absVal = BigInt(digits);
      const value = signNeg ? -absVal : absVal;
      const radices = formatNumberRadices(value);
      return {
        raw,
        inputBase: "DEC",
        value,
        ...radices,
        scientific: formatScientificReadout(Number(value), false),
      };
    } catch {
      return null;
    }
  }

  // 5. Classic integer radices (HEX / BIN / OCT / plain DEC with C suffixes & separators)
  const neg = raw.startsWith("-");
  const hasSign = neg || raw.startsWith("+");
  const stripped = (hasSign ? raw.slice(1) : raw).replace(/[uUlL]+$/g, "").replace(/[_']/g, "");
  if (!stripped) return null;

  let absVal: bigint;
  let inputBase: "HEX" | "BIN" | "OCT" | "DEC";
  let preferredBitWidth: number | undefined;
  let preferredHexDigits: number | undefined;
  let preferredBinBits: number | undefined;
  try {
    if (/^0[xX][0-9a-fA-F]+$/.test(stripped)) {
      absVal = BigInt(stripped);
      inputBase = "HEX";
      const digitLen = stripped.length - 2;
      preferredHexDigits = digitLen;
      preferredBitWidth =
        digitLen <= 2 ? 8 : digitLen <= 4 ? 16 : digitLen <= 8 ? 32 : 64;
    } else if (/^0[bB][01]+$/.test(stripped)) {
      absVal = BigInt(stripped);
      inputBase = "BIN";
      const bitLen = stripped.length - 2;
      preferredBinBits = Math.ceil(bitLen / 4) * 4;
      preferredBitWidth =
        bitLen <= 8 ? 8 : bitLen <= 16 ? 16 : bitLen <= 32 ? 32 : 64;
    } else if (/^0[oO][0-7]+$/.test(stripped)) {
      absVal = BigInt(stripped);
      inputBase = "OCT";
    } else if (/^0[0-7]+$/.test(stripped)) {
      absVal = BigInt(`0o${stripped.slice(1)}`);
      inputBase = "OCT";
    } else if (/^[0-9]+$/.test(stripped)) {
      absVal = BigInt(stripped);
      inputBase = "DEC";
    } else {
      return null;
    }
  } catch {
    return null;
  }

  const value = neg ? -absVal : absVal;
  const radices = formatNumberRadices(value, {
    preferredBitWidth,
    preferredHexDigits,
    preferredBinBits,
  });

  const absNum = Number(absVal);
  const showSci = inputBase === "DEC" && Number.isFinite(absNum) && absNum >= 1000;

  return {
    raw,
    inputBase,
    value,
    preferredBitWidth,
    preferredHexDigits,
    preferredBinBits,
    ...radices,
    scientific: showSci ? formatScientificReadout(Number(value), false) : null,
  };
}

export function findNumberAtOffset(
  lineText: string,
  col: number
): { start: number; end: number; parsed: ParsedNumber } | null {
  NUMBER_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUMBER_TOKEN_RE.exec(lineText)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (col >= start && col <= end) {
      const parsed = parseNumericLiteral(m[0]);
      if (parsed) return { start, end, parsed };
    }
  }
  return null;
}

export function populateFormattedValue(vEl: HTMLElement, kind: RadixKind, val: string) {
  vEl.textContent = "";
  if (kind === "hex" || kind === "f32" || kind === "f64") {
    const digs = document.createElement("span");
    digs.className = "emde-nh-digits";
    digs.textContent = val.startsWith("0x") ? val.slice(2) : val;
    vEl.appendChild(digs);
    return;
  }
  if (kind === "bin") {
    const rawBits = val.startsWith("0b") ? val.slice(2) : val;
    const groups = rawBits.split(" ");
    groups.forEach((grp, idx) => {
      if (idx > 0 && idx % 4 === 0 && groups.length > 4) {
        vEl.appendChild(document.createElement("br"));
      } else if (idx > 0) {
        vEl.appendChild(document.createTextNode(" "));
      }
      const sp = document.createElement("span");
      sp.className = "emde-nh-nib";
      sp.textContent = grp;
      vEl.appendChild(sp);
    });
    return;
  }
  vEl.textContent = val;
}

export function formatSetBitsSummary(uVal: bigint, totalBits: number): string {
  const setBits: number[] = [];
  for (let b = totalBits - 1; b >= 0; b--) {
    if (((uVal >> BigInt(b)) & 1n) === 1n) setBits.push(b);
  }
  if (setBits.length === 0) return "—";
  if (setBits.length <= 8) return `Bit ${setBits.join(", ")}`;
  return `${setBits.length} / ${totalBits} bits`;
}

export interface EngineeringDashboardCardOptions {
  parsed: ParsedNumber | null;
  macroEval?: MacroEvalResult | null;
  definition?: SymbolLocation | null;
  initialPinned?: boolean;
  initialValueOverride?: bigint | null;
  rawCopyText: string;
  anchorBox: AnchorBox;
  pointer: PointerPoint | null;
  getDocKey?: () => string;
  f8?: {
    term: string;
    getHighlights: () => F8HighlightEntry[];
    onToggle: (term: string, clearOnly: boolean) => void;
  } | null;
  onOpenDefinition?: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
  onPulseCopy?: () => void;
  onCopyDismiss: (cardRect: DOMRect) => void;
  onDetachedToPinned: (dom: HTMLDivElement) => void;
  onClosedByAction: () => void;
}

export interface MountedEngineeringCard {
  dom: HTMLDivElement;
  alignAbove: boolean;
  pointerOffsetX: number;
  isPinned: () => boolean;
  reposition: (box: AnchorBox) => void;
  startClosing: () => void;
  destroy: () => void;
}

/**
 * Unified Engineering Dashboard Card (Numeric Literal Radix + Interactive Bit Inspector & C Macro Expansion):
 * - The ONLY auto-appearing floating surface in EMDE ("Information floats, pure actions stay silent").
 * - Shared identically across CodeBlocks (CodeMirror 6), RightInspector Context Window, and Markdown Prose.
 * - Supports Pin + Drag-to-Pin + Per-Tab Isolation (`tabPopoverStore`), unified `HEX -> DEC -> BIN` order (zero OCT).
 */
export function mountEngineeringDashboardCard(
  opts: EngineeringDashboardCardOptions
): MountedEngineeringCard {
  const { parsed, macroEval, definition, anchorBox, pointer } = opts;
  const isMacro = Boolean(macroEval);
  let isPinned = false;
  let unregisterPinned: (() => void) | null = null;
  let activeCopyText = parsed ? parsed.raw : opts.rawCopyText;

  const dom = document.createElement("div");
  dom.className = isMacro
    ? "emde-code-popover emde-number-hover is-numeric emde-macro-popover"
    : "emde-code-popover emde-number-hover is-numeric";
  dom.setAttribute("data-testid", "engineering-dashboard");

  const releaseDashboard = registerDashboard(dom);
  const estWidth = 364;
  let clampedLeft = computePointerAlignedLeft({
    pointer,
    fallbackX: (anchorBox.left + anchorBox.right) / 2,
    copyOffsetX: NUMERIC_CARD_COPY_OFFSET_X,
    estWidth,
  });
  dom.style.left = `${clampedLeft}px`;

  const alignAbove = anchorBox.top > 300;
  if (alignAbove) {
    dom.style.bottom = `${Math.round(window.innerHeight - anchorBox.top + 8)}px`;
  } else {
    dom.style.top = `${Math.round(anchorBox.bottom + 8)}px`;
  }

  dom.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
  });

  // === Top Bar: `[复制] (| [F8]) (| [查看定义]) ... [重置] [32-bit/MACRO] [Pin]` ===
  const bar = document.createElement("div");
  bar.className = "emde-code-popover-bar";

  const actions = document.createElement("div");
  actions.className = "emde-code-popover-actions";

  const triggerCopyDismiss = () => {
    if (isPinned) return;
    opts.onPulseCopy?.();
    opts.onCopyDismiss(dom.getBoundingClientRect());
  };

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "emde-bubble-btn";
  copyBtn.innerHTML = ICON_COPY_13;
  copyBtn.title = "复制";
  copyBtn.setAttribute("aria-label", "复制");
  copyBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    copyWithInlineFeedback(activeCopyText, copyBtn, copyBtn, 13);
    triggerCopyDismiss();
  });
  actions.appendChild(copyBtn);

  if (opts.f8) {
    const f8Cfg = opts.f8;
    const sep = document.createElement("span");
    sep.className = "emde-bubble-sep";
    actions.appendChild(sep);

    const hlBtn = document.createElement("button");
    hlBtn.type = "button";
    hlBtn.innerHTML = ICON_HIGHLIGHTER_13;
    hlBtn.title = "F8 高亮";
    hlBtn.setAttribute("aria-label", "F8 高亮");

    const syncF8BtnVisual = (colorIdx: number | null) => {
      hlBtn.className = "emde-bubble-btn";
      if (colorIdx !== null) {
        hlBtn.classList.add("is-f8-active", `emde-f8-color-${colorIdx % F8_PALETTE_SIZE}`);
      }
    };

    const initialEntry = f8Cfg.getHighlights().find((h) => h.term === f8Cfg.term);
    let curColorIdx: number | null = initialEntry ? initialEntry.colorIndex : null;
    syncF8BtnVisual(curColorIdx);

    hlBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (curColorIdx === null) {
        const used = new Set(f8Cfg.getHighlights().map((h) => h.colorIndex));
        let nextC = 0;
        for (let c = 0; c < F8_PALETTE_SIZE; c++) {
          if (!used.has(c)) {
            nextC = c;
            break;
          }
        }
        curColorIdx = nextC;
      } else {
        curColorIdx = (curColorIdx + 1) % F8_PALETTE_SIZE;
      }
      f8Cfg.onToggle(f8Cfg.term, false);
      syncF8BtnVisual(curColorIdx);
    });

    hlBtn.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      curColorIdx = null;
      f8Cfg.onToggle(f8Cfg.term, true);
      syncF8BtnVisual(null);
    });

    actions.appendChild(hlBtn);
  }

  if (definition && opts.onOpenDefinition) {
    const sep2 = document.createElement("span");
    sep2.className = "emde-bubble-sep";
    actions.appendChild(sep2);

    const locBtn = document.createElement("button");
    locBtn.type = "button";
    locBtn.className = "emde-bubble-btn";
    locBtn.innerHTML = ICON_LOCATE_13;
    locBtn.title = `${definition.relPath}:${definition.startLine}`;
    locBtn.setAttribute("aria-label", "查看定义");
    locBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      opts.onOpenDefinition?.(definition, macroEval ?? null);
      if (!isPinned) opts.onClosedByAction();
    });
    actions.appendChild(locBtn);
  }

  bar.appendChild(actions);

  const barRight = document.createElement("div");
  barRight.className = "emde-code-popover-right";

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "emde-nh-reset-btn";
  resetBtn.setAttribute("data-testid", "bit-reset-btn");
  resetBtn.textContent = "重置";
  resetBtn.style.visibility = "hidden";
  barRight.appendChild(resetBtn);

  const meta = document.createElement("span");
  if (isMacro) {
    meta.className = "emde-number-hover-meta kind-macro";
    meta.textContent = "MACRO";
  } else if (parsed?.isFloat) {
    meta.className = "emde-number-hover-meta";
    meta.textContent = "f32 · IEEE 754";
  } else if (parsed) {
    meta.className = "emde-number-hover-meta";
    meta.textContent = `${parsed.bitWidth}-bit`;
  }
  if (meta.textContent) barRight.appendChild(meta);

  let suppressNextPinClick = false;
  const pinBtn = document.createElement("button");
  pinBtn.type = "button";
  pinBtn.className = "emde-bubble-btn emde-pin-btn";
  pinBtn.setAttribute("data-testid", "popover-pin-btn");
  pinBtn.innerHTML = ICON_PIN_12;
  pinBtn.title = "固定";
  pinBtn.setAttribute("aria-label", "固定");

  const disposePinned = () => {
    releaseDashboard();
    unregisterPinned?.();
    unregisterPinned = null;
    dom.remove();
  };

  const setPinned = (next: boolean) => {
    if (isPinned === next) return;
    if (next) {
      isPinned = true;
      const rect = dom.getBoundingClientRect();
      dom.style.bottom = "";
      dom.style.top = `${Math.round(rect.top)}px`;
      dom.style.left = `${Math.round(rect.left)}px`;
      dom.classList.add("is-pinned");
      pinBtn.classList.add("active");
      pinBtn.title = "取消固定";
      pinBtn.setAttribute("aria-label", "取消固定");
      opts.onDetachedToPinned(dom);
      const tabKey = getActiveTabPopoverKey();
      const docPath = opts.getDocKey?.() || tabKey.split("::")[0] || "";
      const reg = registerPinnedPopover(docPath, tabKey, dom, disposePinned);
      unregisterPinned = reg.unregister;
    } else {
      isPinned = false;
      disposePinned();
    }
  };

  const beginDrag = (ev: MouseEvent, fromPinBtn: boolean) => {
    if (ev.button !== 0) return;
    const rect = dom.getBoundingClientRect();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const originLeft = rect.left;
    const originTop = rect.top;
    let moved = false;

    const onMove = (me: MouseEvent) => {
      const dx = me.clientX - startX;
      const dy = me.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      if (!moved) {
        moved = true;
        dom.classList.add("is-dragging");
        if (!isPinned) setPinned(true);
      }
      const w = rect.width || 296;
      const h = rect.height || 160;
      const nextLeft = Math.max(8, Math.min(originLeft + dx, window.innerWidth - w - 8));
      const nextTop = Math.max(44, Math.min(originTop + dy, window.innerHeight - h - 8));
      dom.style.bottom = "";
      dom.style.left = `${Math.round(nextLeft)}px`;
      dom.style.top = `${Math.round(nextTop)}px`;
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (moved) {
        dom.classList.remove("is-dragging");
        if (fromPinBtn) suppressNextPinClick = true;
      }
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  bar.addEventListener("mousedown", (ev) => {
    if (!(ev.target as HTMLElement).closest("button")) {
      beginDrag(ev, false);
    }
  });
  pinBtn.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    beginDrag(ev, true);
  });
  pinBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (suppressNextPinClick) {
      suppressNextPinClick = false;
      return;
    }
    setPinned(!isPinned);
  });
  barRight.appendChild(pinBtn);
  bar.appendChild(barRight);
  dom.appendChild(bar);

  // === Macro / Enum Expansion Strip (only when expression adds information beyond plain DEC) ===
  const hasMeaningfulExpansion = Boolean(
    macroEval &&
      macroEval.expanded &&
      macroEval.expanded !== macroEval.name &&
      (macroEval.numericValue === null || macroEval.expanded.trim() !== String(macroEval.numericValue))
  );
  if (macroEval && hasMeaningfulExpansion) {
    const expBtn = document.createElement("button");
    expBtn.type = "button";
    expBtn.className = "emde-nh-macro-strip";

    const expTag = document.createElement("span");
    expTag.className = "emde-nh-macro-tag";
    expTag.textContent = "展开";

    const expCode = document.createElement("code");
    expCode.className = "emde-nh-macro-code";
    renderHighlightedCodeInto(expCode, macroEval.expanded, "c");

    const expCopy = document.createElement("span");
    expCopy.className = "emde-nh-copy";
    expCopy.innerHTML = ICON_COPY_12;

    expBtn.appendChild(expTag);
    expBtn.appendChild(expCode);
    expBtn.appendChild(expCopy);
    expBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      copyWithInlineFeedback(macroEval.expanded, expBtn, expCopy, 12);
      triggerCopyDismiss();
    });
    dom.appendChild(expBtn);
  }

  // === Interactive Numeric Radices & Bit Inspector ===
  const buildRadixRow = (label: string, kind: RadixKind) => {
    let val = "";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `emde-nh-row kind-${kind}`;

    const k = document.createElement("span");
    k.className = `emde-nh-key kind-${kind}`;
    k.textContent = label;

    const v = document.createElement("code");
    v.className = `emde-nh-val kind-${kind}`;

    const icon = document.createElement("span");
    icon.className = "emde-nh-copy";
    icon.innerHTML = ICON_COPY_12;

    btn.appendChild(k);
    btn.appendChild(v);
    btn.appendChild(icon);
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      copyWithInlineFeedback(val, btn, icon, 12);
      triggerCopyDismiss();
    });
    return {
      btn,
      update(next: string) {
        if (next === val) return;
        val = next;
        populateFormattedValue(v, kind, val);
      },
    };
  };

  const mountInteractiveFloat = (initialFloat: ParsedNumber) => {
    const initialBits = BigInt(initialFloat.ieee754!.f32Bits);
    let currentBits = initialBits;
    let hoveredBit: number | null = null;

    const list = document.createElement("div");
    list.className = "emde-number-hover-list";
    dom.appendChild(list);

    const bitWrap = document.createElement("div");
    bitWrap.className = "emde-bit-inspector";
    bitWrap.setAttribute("data-testid", "bit-inspector");

    const bitRowsHost = document.createElement("div");
    bitRowsHost.className = "emde-bit-rows";
    bitWrap.appendChild(bitRowsHost);

    const readout = document.createElement("div");
    readout.className = "emde-bit-readout";
    readout.setAttribute("data-testid", "bit-readout");
    bitWrap.appendChild(readout);
    dom.appendChild(bitWrap);

    const dec = buildRadixRow("DEC", "dec");
    const sci = buildRadixRow("SCI", "sci");
    const f32 = buildRadixRow("f32", "f32");
    const f64 = buildRadixRow("f64", "f64");
    const intHex = buildRadixRow("HEX", "hex");
    list.append(dec.btn, f32.btn, f64.btn);

    const cells: HTMLButtonElement[] = [];

    const activeFloatValue = () =>
      currentBits === initialBits
        ? initialFloat.floatValue ?? 0
        : decodeIeee754F32Bits(Number(currentBits));

    const syncFloatReadout = () => {
      const bits32 = Number(currentBits) >>> 0;
      const s = (bits32 >>> 31) & 1;
      const e = (bits32 >>> 23) & 0xff;
      const m = bits32 & 0x7fffff;
      if (hoveredBit !== null) {
        if (hoveredBit === 31) {
          readout.textContent = `Bit 31 · Sign (S=${s})`;
        } else if (hoveredBit >= 23) {
          readout.textContent = `Bit ${hoveredBit} · Exp[${hoveredBit - 23}]`;
        } else {
          readout.textContent = `Bit ${hoveredBit} · Mantissa[${hoveredBit}]`;
        }
      } else {
        const expLabel =
          e === 0 ? "sub/0" : e === 0xff ? "Inf/NaN" : `2${encodeSuperscriptInt(e - 127)}`;
        const mHex = `0x${m.toString(16).toUpperCase().padStart(6, "0")}`;
        readout.textContent = `S=${s} · E=${e} (${expLabel}) · M=${mHex}`;
      }
    };

    const renderState = () => {
      const val = activeFloatValue();
      const info754 = computeIeee754(val);
      const decStr = formatCleanFloatDecimal(val);
      const sciStr = formatScientificReadout(val, true);
      dec.update(decStr);
      if (sciStr) {
        sci.update(sciStr);
        if (!sci.btn.parentNode) dec.btn.after(sci.btn);
      } else {
        sci.btn.remove();
      }
      f32.update(info754.f32Hex);
      f64.update(info754.f64Hex);
      if (Number.isSafeInteger(val)) {
        intHex.update(formatNumberRadices(BigInt(val)).hex);
        if (!intHex.btn.parentNode) list.append(intHex.btn);
      } else {
        intHex.btn.remove();
      }

      const modified = currentBits !== initialBits;
      resetBtn.style.visibility = modified ? "visible" : "hidden";
      activeCopyText = modified ? decStr : initialFloat.raw;

      cells.forEach((cell, bit) => {
        const one = (currentBits & (1n << BigInt(bit))) !== 0n;
        const digit = one ? "1" : "0";
        if (cell.textContent === digit) return;
        cell.textContent = digit;
        cell.classList.toggle("is-one", one);
        cell.setAttribute("aria-pressed", String(one));
      });
      syncFloatReadout();
    };

    dom.dataset.bits = "32";
    bitRowsHost.addEventListener("mouseleave", () => {
      hoveredBit = null;
      syncFloatReadout();
    });
    for (const [rowHi, rowLo] of [
      [31, 16],
      [15, 0],
    ] as Array<[number, number]>) {
      const rowEl = document.createElement("div");
      rowEl.className = "emde-bit-row";
      for (let nibHi = rowHi; nibHi >= rowLo; nibHi -= 4) {
        const nibLo = Math.max(rowLo, nibHi - 3);
        const nibEl = document.createElement("div");
        nibEl.className = "emde-bit-nibble";

        const rangeLbl = document.createElement("div");
        rangeLbl.className = "emde-bit-nibble-range";
        rangeLbl.textContent = `[${nibHi}:${nibLo}]`;
        nibEl.appendChild(rangeLbl);

        const cellsEl = document.createElement("div");
        cellsEl.className = "emde-bit-cells";
        for (let b = nibHi; b >= nibLo; b--) {
          const cell = document.createElement("button");
          cell.type = "button";
          cell.className = "emde-bit-cell";
          cells[b] = cell;
          cell.setAttribute("aria-label", "Bit " + b);
          cell.setAttribute("data-bit", String(b));
          cell.addEventListener("mouseenter", () => {
            hoveredBit = b;
            syncFloatReadout();
          });
          cell.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            currentBits = currentBits ^ (1n << BigInt(b));
            renderState();
          });
          cellsEl.appendChild(cell);
        }
        nibEl.appendChild(cellsEl);
        rowEl.appendChild(nibEl);
      }
      bitRowsHost.appendChild(rowEl);
    }

    resetBtn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      currentBits = initialBits;
      hoveredBit = null;
      renderState();
    };

    renderState();
  };

  const mountInteractiveNumeric = (
    initialValue: bigint,
    originalRawCopy: string,
    fmtOpts?: FormatRadixOptions,
    showSciRow = false
  ) => {
    const origUnsigned = initialValue >= 0n ? initialValue : BigInt.asUintN(32, initialValue);
    const initRadices = formatNumberRadices(initialValue, fmtOpts);
    const displayBits =
      initRadices.bitWidth <= 8
        ? 8
        : initRadices.bitWidth <= 16
        ? 16
        : initRadices.bitWidth <= 32
        ? 32
        : 0;
    const lockedFmt: FormatRadixOptions = {
      preferredBitWidth: fmtOpts?.preferredBitWidth ?? (displayBits || undefined),
      preferredHexDigits: fmtOpts?.preferredHexDigits,
      preferredBinBits: fmtOpts?.preferredBinBits,
    };

    let currentValue =
      opts.initialValueOverride !== undefined && opts.initialValueOverride !== null
        ? opts.initialValueOverride
        : initialValue;
    let hoveredBit: number | null = null;

    const list = document.createElement("div");
    list.className = "emde-number-hover-list";
    dom.appendChild(list);

    const bitWrap = document.createElement("div");
    bitWrap.className = "emde-bit-inspector";
    bitWrap.setAttribute("data-testid", "bit-inspector");

    const bitRowsHost = document.createElement("div");
    bitRowsHost.className = "emde-bit-rows";
    bitWrap.appendChild(bitRowsHost);

    const readout = document.createElement("div");
    readout.className = "emde-bit-readout";
    readout.setAttribute("data-testid", "bit-readout");
    bitWrap.appendChild(readout);

    if (displayBits > 0) {
      dom.appendChild(bitWrap);
    }

    const syncReadout = (uVal: bigint) => {
      if (hoveredBit !== null) {
        const mask = 1n << BigInt(hoveredBit);
        const hexMask = `0x${mask.toString(16).toUpperCase()}`;
        readout.textContent = `Bit ${hoveredBit} · ${hexMask}`;
      } else {
        readout.textContent = formatSetBitsSummary(uVal, displayBits);
      }
    };

    const hex = buildRadixRow("HEX", "hex");
    const dec = buildRadixRow("DEC", "dec");
    const sci = buildRadixRow("SCI", "sci");
    const signed = buildRadixRow("i32", "i32");
    const bin = buildRadixRow("BIN", "bin");
    const ascii = buildRadixRow("ASCII", "ascii");
    list.append(hex.btn, dec.btn, bin.btn);
    const cells: HTMLButtonElement[] = [];
    const unsigned = () => currentValue < 0n ? BigInt.asUintN(32, currentValue) : currentValue;
    const renderState = () => {
      const radices = formatNumberRadices(currentValue, lockedFmt);
      hex.update(radices.hex);
      dec.update(radices.decUnsigned);
      bin.update(radices.binGrouped);
      const sciStr = showSciRow ? formatScientificReadout(Number(currentValue), false) : null;
      if (sciStr) {
        sci.update(sciStr);
        if (!sci.btn.parentNode) dec.btn.after(sci.btn);
      } else sci.btn.remove();
      if (radices.decSigned32) {
        signed.update(radices.decSigned32);
        if (!signed.btn.parentNode) bin.btn.before(signed.btn);
      } else signed.btn.remove();
      if (radices.ascii) {
        ascii.update(radices.ascii);
        if (!ascii.btn.parentNode) list.append(ascii.btn);
      } else ascii.btn.remove();

      const modified = currentValue !== initialValue;
      resetBtn.style.visibility = modified ? "visible" : "hidden";
      activeCopyText = modified ? radices.hex : originalRawCopy;
      const value = unsigned();
      cells.forEach((cell, bit) => {
        const one = (value & (1n << BigInt(bit))) !== 0n;
        const digit = one ? "1" : "0";
        if (cell.textContent === digit) return;
        cell.textContent = digit;
        cell.classList.toggle("is-one", one);
        cell.setAttribute("aria-pressed", String(one));
      });
      syncReadout(value);
    };

    // Keep the same pointer targets through flips, reset and pinning.
    if (displayBits) {
      dom.dataset.bits = String(displayBits);
      // Don't flash the summary while crossing the gaps between cells.
      bitRowsHost.addEventListener("mouseleave", () => {
        hoveredBit = null;
        syncReadout(unsigned());
      });
      const rowSlices: Array<[number, number]> =
        displayBits === 32
          ? [
              [31, 16],
              [15, 0],
            ]
          : [[displayBits - 1, 0]];

      for (const [rowHi, rowLo] of rowSlices) {
        const rowEl = document.createElement("div");
        rowEl.className = "emde-bit-row";
        for (let nibHi = rowHi; nibHi >= rowLo; nibHi -= 4) {
          const nibLo = Math.max(rowLo, nibHi - 3);
          const nibEl = document.createElement("div");
          nibEl.className = "emde-bit-nibble";

          const rangeLbl = document.createElement("div");
          rangeLbl.className = "emde-bit-nibble-range";
          rangeLbl.textContent = `[${nibHi}:${nibLo}]`;
          nibEl.appendChild(rangeLbl);

          const cellsEl = document.createElement("div");
          cellsEl.className = "emde-bit-cells";
          for (let b = nibHi; b >= nibLo; b--) {
            const cell = document.createElement("button");
            cell.type = "button";
            cell.className = "emde-bit-cell";
            cells[b] = cell;
            cell.setAttribute("aria-label", "Bit " + b);
            cell.setAttribute("data-bit", String(b));
            cell.addEventListener("mouseenter", () => {
              hoveredBit = b;
              syncReadout(unsigned());
            });
            cell.addEventListener("click", (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              const nextU = unsigned() ^ (1n << BigInt(b));
              currentValue = nextU === origUnsigned ? initialValue : nextU;
              renderState();
            });
            cellsEl.appendChild(cell);
          }
          nibEl.appendChild(cellsEl);
          rowEl.appendChild(nibEl);
        }
        bitRowsHost.appendChild(rowEl);
      }
    }

    resetBtn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      currentValue = initialValue;
      hoveredBit = null;
      renderState();
    };

    renderState();
  };

  if (parsed?.isFloat && parsed.ieee754) {
    mountInteractiveFloat(parsed);
  } else if (parsed) {
    mountInteractiveNumeric(
      parsed.value,
      parsed.raw,
      {
        preferredBitWidth: parsed.preferredBitWidth,
        preferredHexDigits: parsed.preferredHexDigits,
        preferredBinBits: parsed.preferredBinBits,
      },
      Boolean(parsed.scientific)
    );
  } else if (macroEval && macroEval.numericValue !== null && Number.isFinite(macroEval.numericValue)) {
    mountInteractiveNumeric(
      BigInt(Math.trunc(macroEval.numericValue)),
      opts.rawCopyText,
      inferNumericFormatOptions(macroEval.rawBody)
    );
  }

  document.body.appendChild(dom);
  const measuredW = Math.max(296, dom.getBoundingClientRect().width);
  clampedLeft = computePointerAlignedLeft({
    pointer,
    fallbackX: (anchorBox.left + anchorBox.right) / 2,
    copyOffsetX: NUMERIC_CARD_COPY_OFFSET_X,
    estWidth: measuredW,
  });
  dom.style.left = `${clampedLeft}px`;
  const pointerOffsetX = clampedLeft - anchorBox.left;

  if (opts.initialPinned) {
    setPinned(true);
  }

  return {
    dom,
    alignAbove,
    pointerOffsetX,
    isPinned: () => isPinned,
    reposition(box: AnchorBox) {
      if (isPinned) return;
      const cardW = dom.getBoundingClientRect().width || 296;
      const nextLeft = Math.max(8, Math.min(box.left + pointerOffsetX, window.innerWidth - cardW - 8));
      dom.style.left = `${Math.round(nextLeft)}px`;
      if (alignAbove && box.top > 60) {
        dom.style.top = "";
        dom.style.bottom = `${Math.round(window.innerHeight - box.top + 8)}px`;
      } else {
        dom.style.bottom = "";
        dom.style.top = `${Math.round(box.bottom + 8)}px`;
      }
    },
    startClosing() {
      dom.classList.add("is-closing");
    },
    destroy() {
      if (!isPinned) {
        releaseDashboard();
        dom.remove();
      }
    },
  };
}

export interface FloatingBitCalculatorOptions {
  parsed: ParsedNumber | null;
  macroEval?: MacroEvalResult | null;
  definition?: SymbolLocation | null;
  initialPinned?: boolean;
  initialValueOverride?: bigint | null;
  rawCopyText?: string;
  anchorBox: AnchorBox;
  pointer: PointerPoint | null;
  getDocKey?: () => string;
  scrollContainer?: Element | null;
  getAnchorBox?: () => AnchorBox | null;
  onOpenDefinition?: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
  onPulseCopy?: () => void;
}

let activeUnpinnedCalculatorCleanup: (() => void) | null = null;

export function closeUnpinnedFloatingBitCalculator(): void {
  const fn = activeUnpinnedCalculatorCleanup;
  activeUnpinnedCalculatorCleanup = null;
  fn?.();
}

/**
 * Explicitly launches the interactive Engineering Bit/Radix Calculator (`HEX / DEC / BIN` +
 * clickable `0`/`1` bit grid + `重置` + Pin/Drag + per-tab isolation).
 * Shared by explicit calculator actions and settled number/macro targets in source files.
 */
export function openFloatingBitCalculator(opts: FloatingBitCalculatorOptions): void {
  if (!opts.parsed && !opts.macroEval) return;

  if (!opts.initialPinned) {
    closeUnpinnedFloatingBitCalculator();
  }

  let closed = false;
  let armed = false;
  let dismissTimer: number | null = null;
  let exitTimer: number | null = null;
  let armRaf: number | null = null;
  let card: MountedEngineeringCard | null = null;

  const sc = opts.scrollContainer ?? null;
  const startScrollTop = sc ? sc.scrollTop : 0;
  const startScrollLeft = sc ? sc.scrollLeft : 0;

  const clearTimers = () => {
    if (armRaf !== null) {
      cancelAnimationFrame(armRaf);
      armRaf = null;
    }
    if (dismissTimer !== null) {
      window.clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    if (exitTimer !== null) {
      window.clearTimeout(exitTimer);
      exitTimer = null;
    }
  };

  let detachListeners = () => {};

  const cleanup = (destroyCard = true) => {
    if (closed) return;
    closed = true;
    clearTimers();
    detachListeners();
    if (activeUnpinnedCalculatorCleanup === cleanup) {
      activeUnpinnedCalculatorCleanup = null;
    }
    if (destroyCard && card) {
      card.destroy();
    }
    card = null;
    if (!opts.initialPinned) {
      notifyPassivePopoverVisible(false);
    }
  };

  const isBoxVisible = (box: AnchorBox): boolean => {
    const sr = sc?.getBoundingClientRect();
    const visTop = sr ? Math.max(sr.top, 42) : 42;
    const visBottom = sr ? Math.min(sr.bottom, window.innerHeight - 28) : window.innerHeight - 28;
    const visLeft = sr ? sr.left : 0;
    const visRight = sr ? sr.right : window.innerWidth;
    return (
      box.bottom > visTop + 4 &&
      box.top < visBottom - 4 &&
      box.right > visLeft + 2 &&
      box.left < visRight - 2
    );
  };

  card = mountEngineeringDashboardCard({
    parsed: opts.parsed,
    macroEval: opts.macroEval ?? null,
    definition: opts.definition ?? null,
    initialPinned: opts.initialPinned,
    initialValueOverride: opts.initialValueOverride,
    rawCopyText: opts.rawCopyText ?? opts.parsed?.raw ?? opts.macroEval?.name ?? "",
    anchorBox: opts.anchorBox,
    pointer: opts.pointer,
    getDocKey: opts.getDocKey,
    onOpenDefinition: opts.onOpenDefinition,
    onPulseCopy: opts.onPulseCopy,
    onCopyDismiss: () => {
      if (closed || !card || card.isPinned()) return;
      if (dismissTimer !== null) window.clearTimeout(dismissTimer);
      if (exitTimer !== null) window.clearTimeout(exitTimer);
      dismissTimer = window.setTimeout(() => {
        dismissTimer = null;
        if (closed || !card || card.isPinned()) return;
        card.startClosing();
        exitTimer = window.setTimeout(() => {
          exitTimer = null;
          if (!closed && card && !card.isPinned()) {
            cleanup(true);
          }
        }, EMDE_POPOVER_EXIT_MS);
      }, EMDE_COPY_DISMISS_MS);
    },
    onDetachedToPinned: () => {
      cleanup(false);
    },
    onClosedByAction: () => {
      cleanup(true);
    },
  });

  if (opts.initialPinned || card.isPinned()) {
    closed = true;
    card = null;
    return;
  }

  const onOutsideMouseDown = (ev: MouseEvent) => {
    if (!armed || closed || !card || card.isPinned()) return;
    const t = ev.target as Node | null;
    if (t && card.dom.contains(t)) return;
    cleanup(true);
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (closed || !card || card.isPinned()) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      cleanup(true);
    }
  };

  const onScrollOrResize = () => {
    if (closed || !card || card.isPinned()) return;
    let nextBox: AnchorBox | null = opts.getAnchorBox ? opts.getAnchorBox() : null;
    if (!nextBox && sc) {
      const dy = sc.scrollTop - startScrollTop;
      const dx = sc.scrollLeft - startScrollLeft;
      nextBox = {
        left: opts.anchorBox.left - dx,
        right: opts.anchorBox.right - dx,
        top: opts.anchorBox.top - dy,
        bottom: opts.anchorBox.bottom - dy,
      };
    }
    if (!nextBox) return;
    if (!isBoxVisible(nextBox)) {
      cleanup(true);
      return;
    }
    card.reposition(nextBox);
  };

  const unsubscribeBus = onDismissPassivePopovers(() => {
    if (!closed && card && !card.isPinned()) {
      cleanup(true);
    }
  });

  window.addEventListener("mousedown", onOutsideMouseDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  sc?.addEventListener("scroll", onScrollOrResize, { passive: true });
  window.addEventListener("resize", onScrollOrResize, { passive: true });

  detachListeners = () => {
    unsubscribeBus();
    window.removeEventListener("mousedown", onOutsideMouseDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
    sc?.removeEventListener("scroll", onScrollOrResize);
    window.removeEventListener("resize", onScrollOrResize);
  };

  armRaf = requestAnimationFrame(() => {
    armRaf = null;
    armed = true;
  });

  activeUnpinnedCalculatorCleanup = cleanup;
  notifyPassivePopoverVisible(true);
}
