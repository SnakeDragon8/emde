import type { MacroEvalResult, SymbolPeekInfo } from "@/types/emde";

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
  decPrimary: string;
  isNegativeInput: boolean;
  altIntLabel: string | null;
  altIntValue: string | null;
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


export type RadixKind = "hex" | "dec" | "bin" | "i32" | "ascii" | "sci" | "f32" | "f64";

/**
 * Parse a Rust-evaluated C macro value into an exact `bigint`, preferring `hexValue`
 * (which preserves full 64-bit precision above `Number.MAX_SAFE_INTEGER`) before
 * falling back to `numericValue`.
 */
export function resolveMacroBigInt(
  macroEval: Pick<MacroEvalResult, "hexValue" | "numericValue"> | null | undefined
): bigint | null {
  if (!macroEval) return null;
  if (macroEval.hexValue) {
    const trimmed = macroEval.hexValue.trim();
    const neg = trimmed.startsWith("-");
    const mag = neg || trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
    if (/^0[xX][0-9a-fA-F]+$/.test(mag)) {
      try {
        const abs = BigInt(mag);
        return neg ? -abs : abs;
      } catch {
        // Fall through to numericValue
      }
    }
  }
  if (macroEval.numericValue !== null && Number.isFinite(macroEval.numericValue)) {
    return BigInt(Math.trunc(macroEval.numericValue));
  }
  return null;
}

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

function inferSignedMinBitWidth(value: bigint): number {
  if (value >= -128n && value <= 127n) return 8;
  if (value >= -32768n && value <= 32767n) return 16;
  if (value >= -2147483648n && value <= 2147483647n) return 32;
  return 64;
}

export function formatNumberRadices(
  value: bigint,
  options?: FormatRadixOptions
): FormattedRadices {
  const isNegativeInput = value < 0n;
  let bitWidth: number;
  let u: bigint;
  if (isNegativeInput) {
    const minSigned = inferSignedMinBitWidth(value);
    const desired = Math.max(minSigned, options?.preferredBitWidth ?? 0);
    bitWidth = desired <= 8 ? 8 : desired <= 16 ? 16 : desired <= 32 ? 32 : 64;
    u = BigInt.asUintN(bitWidth, value);
  } else {
    u = value;
    const naturalBits = u === 0n ? 1 : u.toString(2).length;
    const effectiveBits = Math.max(naturalBits, options?.preferredBitWidth ?? 0);
    bitWidth =
      effectiveBits <= 8 ? 8 : effectiveBits <= 16 ? 16 : effectiveBits <= 32 ? 32 : 64;
  }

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

  const decUnsigned = u.toString(10);
  const signedAtWidth = BigInt.asIntN(bitWidth, u).toString(10);
  const decPrimary = isNegativeInput ? value.toString(10) : decUnsigned;

  let altIntLabel: string | null = null;
  let altIntValue: string | null = null;
  if (isNegativeInput) {
    altIntLabel = `u${bitWidth}`;
    altIntValue = decUnsigned;
  } else if (signedAtWidth !== decUnsigned) {
    altIntLabel = `i${bitWidth}`;
    altIntValue = signedAtWidth;
  }

  const decSigned32 =
    signedAtWidth !== decUnsigned
      ? signedAtWidth
      : isNegativeInput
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
    decUnsigned,
    decPrimary,
    isNegativeInput,
    altIntLabel,
    altIntValue,
    decSigned32,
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

export function formatSetBitsSummary(uVal: bigint, totalBits: number): string {
  const setBits: number[] = [];
  for (let b = totalBits - 1; b >= 0; b--) {
    if (((uVal >> BigInt(b)) & 1n) === 1n) setBits.push(b);
  }
  if (setBits.length === 0) return "—";
  if (setBits.length <= 8) return `Bit ${setBits.join(", ")}`;
  return `${setBits.length} / ${totalBits} bits`;
}
