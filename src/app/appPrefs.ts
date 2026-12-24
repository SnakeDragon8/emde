import type { ThemeMode } from "@/types/emde";

export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 24;
export const FONT_SIZE_DEFAULT = 16;

export const LEFT_WIDTH_DEFAULT = 248;
export const LEFT_WIDTH_MIN = 200;
export const LEFT_WIDTH_MAX = 380;

export const RIGHT_WIDTH_DEFAULT = 460;
export const RIGHT_WIDTH_MIN = 340;
export const RIGHT_WIDTH_MAX = 720;
export const RIGHT_WIDTH_EXPANDED_MIN = 600;

export const F8_PALETTE_SIZE = 6;

export const AUTO_SAVE_DEBOUNCE_MS = 2500;
export const LARGE_DOC_DEBOUNCE_MS = 120;
export const PROOFREAD_DEBOUNCE_MS = 150;

/**
 * Single source of truth for window chrome backdrop colors across:
 * - `src/themes/{light,sepia,dark}.css` (`--emde-bg-chrome`)
 * - `index.html` boot script
 * - `src/app/usePreferencesAndToasts.ts`
 * - `src-tauri/src/commands/platform.rs` (`theme_bg_color`)
 */
export const THEME_WINDOW_BG: Record<ThemeMode, string> = {
  light: "#f5f5f7",
  sepia: "#edeae0",
  dark: "#161618",
};

export function nowClock(): string {
  return new Date().toTimeString().slice(0, 8);
}

export function readPref<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  try {
    const v = localStorage.getItem(key) as T | null;
    if (v && allowed.includes(v)) return v;
  } catch {
    // ignore
  }
  return fallback;
}

export function readNumPref(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null || raw.trim() === "") return fallback;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= min && n <= max) return n;
  } catch {
    // ignore
  }
  return fallback;
}

export function makeBenchmarkDoc(): string {
  const parts: string[] = [
    "# 5,000 行外设驱动基准文档\n\n包含 50 个 C 代码块与 5,000+ 行标准 Markdown。\n",
  ];
  for (let i = 1; i <= 50; i++) {
    parts.push(`## 第 ${i} 节：外设模块 ${i} 寄存器说明\n`);
    for (let p = 0; p < 8; p++) {
      parts.push(
        `通道 ${i}.${p + 1}：基址 \`0x2000${(i * 16 + p)
          .toString(16)
          .padStart(4, "0")
          .toUpperCase()}\`，DMA 半满与全满中断响应控制在 5 us 内。\n`
      );
    }
    parts.push("```c");
    parts.push(`typedef struct { uint32_t ctrl; uint32_t status; uint16_t len; } Periph${i}_t;`);
    for (let l = 0; l < 78; l++) {
      parts.push(
        `static inline uint32_t periph_${i}_step_${l}(uint32_t reg) { return (reg ^ 0x${(
          i * 256 +
          l
        )
          .toString(16)
          .padStart(4, "0")}) + ${l}; }`
      );
    }
    parts.push("```\n");
  }
  return parts.join("\n");
}
