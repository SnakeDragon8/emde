import { registerBlockingOverlay } from "@/utils/overlayBus";

export const LANGUAGE_PRESETS: Array<{ info: string; tag: string }> = [
  { info: "c", tag: "C / 嵌入式" },
  { info: "cpp", tag: "C++" },
  { info: "asm", tag: "汇编 (ARM/RISC-V)" },
  { info: "ld", tag: "链接脚本 (LD/SCT/ICF)" },
  { info: "cmake", tag: "CMake" },
  { info: "make", tag: "Makefile" },
  { info: "dts", tag: "设备树 (DTS)" },
  { info: "kconfig", tag: "Kconfig" },
  { info: "verilog", tag: "Verilog / SV" },
  { info: "rust", tag: "Rust" },
  { info: "python", tag: "Python" },
  { info: "bash", tag: "Shell" },
  { info: "json", tag: "JSON" },
  { info: "yaml", tag: "YAML" },
  { info: "toml", tag: "TOML" },
  { info: "ini", tag: "INI / CFG" },
  { info: "diff", tag: "Diff / Patch" },
  { info: "javascript", tag: "JavaScript" },
  { info: "typescript", tag: "TypeScript" },
  { info: "css", tag: "CSS" },
  { info: "mermaid", tag: "流程图" },
  { info: "html live", tag: "交互 HTML" },
  { info: "svg live", tag: "矢量 SVG" },
  { info: "text", tag: "纯文本" },
];

export interface OpenLangPickerOptions {
  anchorEl: HTMLElement;
  currentInfo: string;
  onSelect: (nextInfoRaw: string) => void;
  onClosed: () => void;
}

export function openCodeBlockLangPicker(opts: OpenLangPickerOptions): () => void {
  let closed = false;
  let releaseOverlay: () => void = () => {};
  const rect = opts.anchorEl.getBoundingClientRect();

  const picker = document.createElement("div");
  picker.className = "emde-lang-picker";
  picker.setAttribute("data-testid", "lang-picker");
  picker.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 190))}px`;
  const top =
    rect.bottom + 240 > window.innerHeight ? Math.max(46, rect.top - 235) : rect.bottom + 4;
  picker.style.top = `${top}px`;

  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "筛选或输入语言…";
  input.value = "";
  picker.appendChild(input);

  const list = document.createElement("div");
  list.className = "emde-lang-picker-list";
  picker.appendChild(list);

  const close = () => {
    if (closed) return;
    closed = true;
    opts.onClosed();
    releaseOverlay();
    document.removeEventListener("mousedown", onOutsideDown, true);
    picker.remove();
  };
  releaseOverlay = registerBlockingOverlay("lang-picker", { onEscape: close });

  const applyLang = (nextInfoRaw: string) => {
    close();
    opts.onSelect(nextInfoRaw);
  };

  const renderOptions = (filter: string) => {
    list.innerHTML = "";
    const q = filter.trim().toLowerCase();
    const matched = LANGUAGE_PRESETS.filter(
      (p) => !q || p.info.includes(q) || p.tag.toLowerCase().includes(q)
    );
    if (q && !matched.some((p) => p.info === q)) {
      matched.unshift({ info: q, tag: "自定义" });
    }
    for (const preset of matched) {
      const opt = document.createElement("button");
      opt.type = "button";
      opt.className = `emde-lang-option ${preset.info === opts.currentInfo ? "active" : ""}`;
      const nameSpan = document.createElement("span");
      nameSpan.textContent = preset.info;
      const tagSpan = document.createElement("span");
      tagSpan.className = "emde-lang-option-tag";
      tagSpan.textContent = preset.tag;
      opt.append(nameSpan, tagSpan);
      opt.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        applyLang(preset.info);
      });
      list.appendChild(opt);
    }
  };

  renderOptions("");
  input.addEventListener("input", () => renderOptions(input.value));
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") {
      ev.preventDefault();
      const firstBtn = list.querySelector<HTMLButtonElement>(".emde-lang-option");
      if (input.value.trim()) applyLang(input.value);
      else if (firstBtn) firstBtn.dispatchEvent(new MouseEvent("mousedown"));
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      close();
    }
  });

  const onOutsideDown = (ev: MouseEvent) => {
    if (!picker.contains(ev.target as Node) && ev.target !== opts.anchorEl) {
      close();
    }
  };

  document.body.appendChild(picker);
  document.addEventListener("mousedown", onOutsideDown, true);
  requestAnimationFrame(() => input.focus());

  return close;
}
