import type { SvdAccess } from "@/types/emde";

export function formatRegHexValue(value: number, sizeBits: number): string {
  const nibbles = Math.ceil(Math.min(64, Math.max(8, sizeBits)) / 4);
  const masked =
    sizeBits >= 32
      ? (BigInt(value >>> 0) & ((1n << BigInt(sizeBits)) - 1n))
      : BigInt(value & ((1 << sizeBits) - 1));
  return `0x${masked.toString(16).toUpperCase().padStart(nibbles, "0")}`;
}

export function extractFieldBits(regVal: number, bitOffset: number, bitWidth: number): number {
  if (bitWidth <= 0 || bitOffset >= 32) return 0;
  const mask = bitWidth >= 32 ? 0xffffffff : (1 << bitWidth) - 1;
  return ((regVal >>> bitOffset) & mask) >>> 0;
}

export function setFieldBits(
  regVal: number,
  bitOffset: number,
  bitWidth: number,
  nextFieldVal: number
): number {
  if (bitWidth <= 0 || bitOffset >= 32) return regVal >>> 0;
  const mask = bitWidth >= 32 ? 0xffffffff : ((1 << bitWidth) - 1) >>> 0;
  const shiftedMask = (mask << bitOffset) >>> 0;
  const cleared = (regVal & ~shiftedMask) >>> 0;
  const inserted = (((nextFieldVal & mask) << bitOffset) >>> 0);
  return (cleared | inserted) >>> 0;
}

export function toggleBitInReg(regVal: number, bit: number): number {
  if (bit < 0 || bit >= 32) return regVal >>> 0;
  return (regVal ^ ((1 << bit) >>> 0)) >>> 0;
}

export function formatFieldMaskC(bitOffset: number, bitWidth: number): string {
  if (bitWidth === 1) {
    return `(1U << ${bitOffset})`;
  }
  const mask = bitWidth >= 32 ? 0xffffffff : ((1 << bitWidth) - 1) >>> 0;
  return `(0x${mask.toString(16).toUpperCase()}U << ${bitOffset})`;
}

export function formatRegisterAssignmentC(
  query: string,
  value: number,
  sizeBits: number,
  originalValue?: number
): string {
  const hex = formatRegHexValue(value, sizeBits);
  if (originalValue !== undefined && originalValue !== value) {
    const setMask = (value & ~originalValue) >>> 0;
    const clearMask = (originalValue & ~value) >>> 0;
    if (clearMask === 0 && setMask !== 0) {
      return `${query} |= ${formatRegHexValue(setMask, sizeBits)}U;`;
    }
    if (setMask === 0 && clearMask !== 0) {
      return `${query} &= ~${formatRegHexValue(clearMask, sizeBits)}U;`;
    }
  }
  return `${query} = ${hex}U;`;
}

export function formatAccessBadge(access: SvdAccess): string {
  switch (access) {
    case "readOnly":
      return "RO";
    case "writeOnly":
      return "WO";
    case "writeOnce":
      return "W1";
    case "readWriteOnce":
      return "RW1";
    default:
      return "RW";
  }
}

/**
 * Updates the assigned hex value for `targetQuery` inside a ```` ```reg ```` code block
 * without touching directives, other registers, or manual `[bit]` fallback lines.
 */
export function rewriteRegBlockValue(
  rawCode: string,
  targetQuery: string,
  nextValue: number,
  sizeBits: number
): string {
  const nextHex = formatRegHexValue(nextValue, sizeBits);
  const lines = rawCode.split(/\r?\n/);
  let replaced = false;

  const out = lines.map((line) => {
    if (replaced) return line;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("[")) return line;
    const eqIdx = line.indexOf("=");
    if (eqIdx >= 0) {
      const lhs = line.slice(0, eqIdx).trim();
      if (lhs.toUpperCase() === targetQuery.trim().toUpperCase()) {
        replaced = true;
        return `${lhs} = ${nextHex}`;
      }
    } else if (trimmed.replace(/;$/, "").toUpperCase() === targetQuery.trim().toUpperCase()) {
      replaced = true;
      return `${targetQuery.trim()} = ${nextHex}`;
    }
    return line;
  });

  return out.join("\n");
}
