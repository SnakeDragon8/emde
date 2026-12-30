import React, { useEffect, useRef } from "react";
import {
  AlertTriangle,
  Binary,
  Calculator,
  CheckSquare,
  Code2,
  Cpu,
  GitBranch,
  HardDrive,
  Heading2,
  Heading3,
  Info,
  LayoutTemplate,
  Minus,
  Quote,
  Sigma,
  Table2,
  Waves,
} from "lucide-react";
import { getPluginSlashItems, type PluginSlashItemSpec } from "@/codeblock/codeBlockPlugins";
import { registerBlockingOverlay } from "@/utils/overlayBus";

export interface SlashMenuItem {
  id: string;
  label: string;
  keywords: string[];
  hint: string;
  icon: React.ReactNode;
}

function renderPluginSlashIcon(kind: PluginSlashItemSpec["iconKind"]): React.ReactNode {
  switch (kind) {
    case "mermaid":
      return <GitBranch size={14} />;
    case "html":
      return <LayoutTemplate size={14} />;
    case "hex":
      return <Binary size={14} />;
    case "reg":
      return <Cpu size={14} />;
    case "wavedrom":
      return <Waves size={14} />;
    case "memmap":
      return <HardDrive size={14} />;
    case "calc":
      return <Calculator size={14} />;
  }
}

const CORE_SLASH_BEFORE_PLUGINS: SlashMenuItem[] = [
  {
    id: "code",
    label: "代码块",
    keywords: ["code", "c", "dm", "daima", "fence"],
    hint: "```c",
    icon: <Code2 size={14} />,
  },
  {
    id: "math",
    label: "数学公式块",
    keywords: ["math", "latex", "gs", "gongshi", "formula"],
    hint: "$$",
    icon: <Sigma size={14} />,
  },
  {
    id: "table",
    label: "表格 (3×3)",
    keywords: ["table", "bg", "biaoge"],
    hint: "| | |",
    icon: <Table2 size={14} />,
  },
];

const CORE_SLASH_AFTER_PLUGINS: SlashMenuItem[] = [
  {
    id: "h2",
    label: "二级标题",
    keywords: ["h2", "heading", "bt", "biaoti"],
    hint: "##",
    icon: <Heading2 size={14} />,
  },
  {
    id: "h3",
    label: "三级标题",
    keywords: ["h3", "heading", "bt"],
    hint: "###",
    icon: <Heading3 size={14} />,
  },
  {
    id: "todo",
    label: "待办清单",
    keywords: ["todo", "task", "check", "db"],
    hint: "- [ ]",
    icon: <CheckSquare size={14} />,
  },
  {
    id: "quote",
    label: "引用块",
    keywords: ["quote", "blockquote", "yy"],
    hint: ">",
    icon: <Quote size={14} />,
  },
  {
    id: "callout-note",
    label: "说明提示框",
    keywords: ["note", "callout", "alert", "info", "tishi", "shuoming"],
    hint: "> [!NOTE]",
    icon: <Info size={14} />,
  },
  {
    id: "callout-warning",
    label: "注意警告框",
    keywords: ["warning", "warn", "caution", "callout", "zhuyi", "jinggao"],
    hint: "> [!WARNING]",
    icon: <AlertTriangle size={14} />,
  },
  {
    id: "hr",
    label: "分割线",
    keywords: ["hr", "divider", "line", "fgx"],
    hint: "---",
    icon: <Minus size={14} />,
  },
];

export function getSlashMenuItems(): SlashMenuItem[] {
  const pluginItems: SlashMenuItem[] = getPluginSlashItems().map((item) => ({
    id: item.id,
    label: item.label,
    keywords: item.keywords,
    hint: item.hint,
    icon: renderPluginSlashIcon(item.iconKind),
  }));
  return [...CORE_SLASH_BEFORE_PLUGINS, ...pluginItems, ...CORE_SLASH_AFTER_PLUGINS];
}

export const SLASH_MENU_ITEMS: SlashMenuItem[] = getSlashMenuItems();

export function filterSlashItems(query: string): SlashMenuItem[] {
  const all = getSlashMenuItems();
  const q = query.trim().toLowerCase();
  if (!q) return all;
  return all.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      item.id.includes(q) ||
      item.keywords.some((k) => k.includes(q))
  );
}

export interface SlashMenuState {
  from: number;
  to: number;
  query: string;
  left: number;
  top: number;
  activeIdx: number;
}

interface SlashMenuProps {
  state: SlashMenuState | null;
  items: SlashMenuItem[];
  onSelect: (id: string) => void;
  onHoverIdx: (idx: number) => void;
  onClose: () => void;
}

export const SlashMenu: React.FC<SlashMenuProps> = ({
  state,
  items,
  onSelect,
  onHoverIdx,
  onClose,
}) => {
  const boxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!state) return;
    const release = registerBlockingOverlay("slash-menu", { onEscape: onClose });
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("mousedown", onDown, true);
    return () => {
      release();
      window.removeEventListener("mousedown", onDown, true);
    };
  }, [state, onClose]);

  useEffect(() => {
    const activeEl = boxRef.current?.querySelector<HTMLElement>(".emde-slash-item.active");
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [state?.activeIdx]);

  if (!state || items.length === 0) return null;

  const left = Math.max(12, Math.min(state.left, window.innerWidth - 252));
  const estHeight = Math.min(280, items.length * 34 + 12);
  const top =
    state.top + estHeight + 12 > window.innerHeight
      ? Math.max(46, state.top - estHeight - 28)
      : state.top + 6;
  const safeIdx = Math.min(Math.max(0, state.activeIdx), items.length - 1);

  return (
    <div
      ref={boxRef}
      className="emde-slash-menu"
      data-testid="slash-menu"
      style={{ left: `${left}px`, top: `${top}px` }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {items.map((item, idx) => (
        <button
          key={item.id}
          type="button"
          className={`emde-slash-item ${idx === safeIdx ? "active" : ""}`}
          onMouseMove={() => {
            if (idx !== safeIdx) onHoverIdx(idx);
          }}
          onClick={() => onSelect(item.id)}
        >
          <span className="emde-slash-icon">{item.icon}</span>
          <span className="emde-slash-label">{item.label}</span>
          <kbd className="emde-slash-hint">{item.hint}</kbd>
        </button>
      ))}
    </div>
  );
};
