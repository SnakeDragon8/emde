import { registerBlockingOverlay } from "@/utils/overlayBus";
import { getPluginLangPresets } from "./codeBlockPlugins";

export interface LanguagePreset {
  info: string;
  aliases?: string[];
}

const CORE_LANGUAGE_PRESETS: LanguagePreset[] = [
  { info: "c", aliases: ["h"] },
  { info: "cpp", aliases: ["c++", "cc", "cxx", "hpp"] },
  { info: "asm", aliases: ["s", "armasm", "gas"] },
  { info: "ld", aliases: ["lds", "linker", "sct", "icf"] },
  { info: "cmake" },
  { info: "make", aliases: ["makefile", "mk"] },
  { info: "dts", aliases: ["devicetree", "dtsi"] },
  { info: "kconfig" },
  { info: "verilog", aliases: ["sv", "systemverilog", "v"] },
  { info: "rust", aliases: ["rs"] },
  { info: "python", aliases: ["py"] },
  { info: "bash", aliases: ["sh", "shell", "zsh"] },
  { info: "json" },
  { info: "yaml", aliases: ["yml"] },
  { info: "toml" },
  { info: "ini", aliases: ["cfg", "conf"] },
  { info: "diff", aliases: ["patch"] },
  { info: "javascript", aliases: ["js"] },
  { info: "typescript", aliases: ["ts"] },
  { info: "css" },
  { info: "markdown", aliases: ["md"] },
  { info: "text", aliases: ["txt", "plain"] },
];

export function getLanguagePresets(): LanguagePreset[] {
  const seen = new Set<string>();
  const merged: LanguagePreset[] = [];
  const pushUnique = (preset: LanguagePreset) => {
    const key = preset.info.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(preset);
  };
  for (const p of CORE_LANGUAGE_PRESETS) {
    if (p.info === "markdown") {
      for (const pp of getPluginLangPresets()) pushUnique(pp);
    }
    pushUnique(p);
  }
  return merged;
}

export const LANGUAGE_PRESETS: LanguagePreset[] = getLanguagePresets();

export interface OpenLangPickerOptions {
  anchorEl: HTMLElement;
  currentInfo: string;
  onSelect: (nextInfoRaw: string) => void;
  onClosed: () => void;
  /** Focus input synchronously on mount so rapid ` ```c<Enter> ` never drops a keystroke. */
  immediateFocus?: boolean;
  /** When true, pressing Enter on an empty input confirms plain text rather than selecting preset #0. */
  emptySelectsPlain?: boolean;
  /** Called when Escape dismisses the picker so focus can drop cleanly into the code editor. */
  onDismissFocusCode?: () => void;
  /** Called when Backspace is pressed on an empty input (lets a fresh empty fence revert to prose). */
  onCancelEmpty?: () => void;
}

export function matchLanguagePresets(filter: string): LanguagePreset[] {
  const presets = getLanguagePresets();
  const q = filter.trim().toLowerCase();
  if (!q) return presets;

  const scored: Array<{ preset: LanguagePreset; rank: number; order: number }> = [];
  presets.forEach((preset, order) => {
    const infoLower = preset.info.toLowerCase();
    const aliases = preset.aliases ?? [];
    if (infoLower === q) {
      scored.push({ preset, rank: 0, order });
    } else if (aliases.includes(q)) {
      scored.push({ preset, rank: 1, order });
    } else if (infoLower.startsWith(q)) {
      scored.push({ preset, rank: 2, order });
    } else if (aliases.some((a) => a.startsWith(q))) {
      scored.push({ preset, rank: 3, order });
    } else if (infoLower.includes(q)) {
      scored.push({ preset, rank: 4, order });
    }
  });

  scored.sort((a, b) => a.rank - b.rank || a.order - b.order);
  const matched = scored.map((s) => s.preset);
  if (!matched.some((p) => p.info.toLowerCase() === q)) {
    matched.push({ info: q });
  }
  return matched;
}

export function openCodeBlockLangPicker(opts: OpenLangPickerOptions): () => void {
  let closed = false;
  let releaseOverlay: () => void = () => {};
  let matched: LanguagePreset[] = [];
  let activeIdx = 0;
  let navigatedWithArrows = false;
  const rect = opts.anchorEl.getBoundingClientRect();

  const picker = document.createElement("div");
  picker.className = "emde-lang-picker";
  picker.setAttribute("data-testid", "lang-picker");
  picker.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 140))}px`;
  const top =
    rect.bottom + 240 > window.innerHeight ? Math.max(46, rect.top - 235) : rect.bottom + 4;
  picker.style.top = `${top}px`;

  const input = document.createElement("input");
  input.type = "text";
  input.setAttribute("aria-label", "语言");
  input.value = "";
  picker.appendChild(input);

  const list = document.createElement("div");
  list.className = "emde-lang-picker-list";
  picker.appendChild(list);

  const close = (focusCode = false) => {
    if (closed) return;
    closed = true;
    opts.onClosed();
    releaseOverlay();
    document.removeEventListener("mousedown", onOutsideDown, true);
    picker.remove();
    if (focusCode) {
      opts.onDismissFocusCode?.();
    }
  };
  releaseOverlay = registerBlockingOverlay("lang-picker", { onEscape: () => close(true) });

  const applyLang = (nextInfoRaw: string) => {
    close(false);
    opts.onSelect(nextInfoRaw);
  };

  const syncActiveHighlight = () => {
    const buttons = list.querySelectorAll<HTMLButtonElement>(".emde-lang-option");
    buttons.forEach((btn, idx) => {
      const isActive = idx === activeIdx;
      btn.classList.toggle("active", isActive);
      if (isActive && navigatedWithArrows) {
        btn.scrollIntoView({ block: "nearest" });
      }
    });
  };

  const renderOptions = (filter: string) => {
    list.innerHTML = "";
    matched = matchLanguagePresets(filter);
    const q = filter.trim();
    if (q) {
      activeIdx = 0;
    } else {
      const curIdx = matched.findIndex((p) => p.info === opts.currentInfo);
      activeIdx = curIdx >= 0 ? curIdx : 0;
    }
    navigatedWithArrows = false;

    matched.forEach((preset, idx) => {
      const opt = document.createElement("button");
      opt.type = "button";
      opt.className = `emde-lang-option ${idx === activeIdx ? "active" : ""}`;
      opt.textContent = preset.info;
      opt.addEventListener("mouseenter", () => {
        activeIdx = idx;
        syncActiveHighlight();
      });
      opt.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        applyLang(preset.info);
      });
      list.appendChild(opt);
    });
  };

  renderOptions("");
  input.addEventListener("input", () => renderOptions(input.value));
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.isComposing) return;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (matched.length > 0) {
        navigatedWithArrows = true;
        activeIdx = (activeIdx + 1) % matched.length;
        syncActiveHighlight();
      }
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (matched.length > 0) {
        navigatedWithArrows = true;
        activeIdx = (activeIdx - 1 + matched.length) % matched.length;
        syncActiveHighlight();
      }
    } else if (ev.key === "Enter" || ev.key === "Tab") {
      ev.preventDefault();
      const raw = input.value.trim();
      if (raw) {
        applyLang(matched[activeIdx]?.info ?? raw);
      } else if (navigatedWithArrows && matched[activeIdx]) {
        applyLang(matched[activeIdx].info);
      } else if (opts.emptySelectsPlain) {
        applyLang("text");
      } else if (matched[activeIdx]) {
        applyLang(matched[activeIdx].info);
      } else {
        close(true);
      }
    } else if (ev.key === "Backspace" && input.value.length === 0 && opts.onCancelEmpty) {
      ev.preventDefault();
      close(false);
      opts.onCancelEmpty();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      close(true);
    }
  });

  const onOutsideDown = (ev: MouseEvent) => {
    if (!picker.contains(ev.target as Node) && ev.target !== opts.anchorEl) {
      close(false);
    }
  };

  document.body.appendChild(picker);
  document.addEventListener("mousedown", onOutsideDown, true);
  if (opts.immediateFocus) {
    input.focus({ preventScroll: true });
  } else {
    requestAnimationFrame(() => {
      if (!closed) input.focus({ preventScroll: true });
    });
  }

  return () => close(false);
}
