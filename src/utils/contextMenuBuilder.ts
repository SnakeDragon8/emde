import type { ContextMenuAction, ContextMenuEntry, ContextMenuIconButton } from "@/types/emde";
import {
  HEADING_LABELS,
  type HeadingLevel,
  type InsertBlockKind,
  type ProseContextSnapshot,
} from "@/editor/pmCommands";

export interface TextEditCoreHandlers {
  hasSelection: boolean;
  onCut: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onSelectAll: () => void;
}

export function buildTextEditCore(h: TextEditCoreHandlers): ContextMenuEntry[] {
  return [
    {
      kind: "icon-row",
      id: "edit-strip",
      columns: 4,
      buttons: [
        {
          id: "edit-cut",
          label: "剪切",
          shortcut: "Ctrl+X",
          icon: "cut",
          disabled: !h.hasSelection,
          run: h.onCut,
        },
        {
          id: "edit-copy",
          label: "复制",
          shortcut: "Ctrl+C",
          icon: "copy",
          disabled: !h.hasSelection,
          run: h.onCopy,
        },
        {
          id: "edit-paste",
          label: "粘贴",
          shortcut: "Ctrl+V",
          icon: "paste",
          run: h.onPaste,
        },
        {
          id: "edit-select-all",
          label: "全选",
          shortcut: "Ctrl+A",
          icon: "select-all",
          run: h.onSelectAll,
        },
      ],
    },
  ];
}

export function buildReadOnlyEditCore(opts: {
  hasSelection: boolean;
  onCopy: () => void;
  onSelectAll: () => void;
}): ContextMenuEntry[] {
  return [
    {
      kind: "icon-row",
      id: "edit-strip",
      columns: 2,
      buttons: [
        {
          id: "edit-copy",
          label: "复制",
          shortcut: "Ctrl+C",
          icon: "copy",
          disabled: !opts.hasSelection,
          run: opts.onCopy,
        },
        {
          id: "edit-select-all",
          label: "全选",
          shortcut: "Ctrl+A",
          icon: "select-all",
          run: opts.onSelectAll,
        },
      ],
    },
  ];
}

export interface ProseTableMenuHandlers {
  onAddRowBefore: () => void;
  onAddRowAfter: () => void;
  onAddColBefore: () => void;
  onAddColAfter: () => void;
  onMoveRowUp: () => void;
  onMoveRowDown: () => void;
  onMoveColLeft: () => void;
  onMoveColRight: () => void;
  onDeleteRow: () => void;
  onDeleteCol: () => void;
  onCopyTable: () => void;
  onFormatTable: () => void;
  onDeleteTable: () => void;
}

export interface ProseContextMenuOptions {
  context: ProseContextSnapshot;
  existingLinkHref: string | null;
  core: {
    onCut: () => void;
    onCopy: () => void;
    onPaste: () => void;
    onDelete: () => void;
    canDelete: boolean;
  };
  copyPasteAs: {
    onCopyMarkdown: () => void;
    onCopyHtml: () => void;
    onCopySimplified: () => void;
    onCopyPlainText: () => void;
    onPastePlainText: () => void;
  };
  format: {
    onBold: () => void;
    onItalic: () => void;
    onInlineCode: () => void;
    onEditLink: () => void;
    onOpenLink?: () => void;
    onRemoveLink?: () => void;
    onStrike: () => void;
    onUnderline: () => void;
    onHighlight: () => void;
    onSup?: () => void;
    onSub?: () => void;
    onClearFormat: () => void;
    onToggleQuote: () => void;
    onToggleOrderedList: () => void;
    onToggleBulletList: () => void;
    onToggleTaskList: () => void;
    onSetHeading: (level: HeadingLevel) => void;
    onSetParagraph: () => void;
  };
  insert: {
    onInsertImage: () => void;
    onInsertBlock: (kind: InsertBlockKind) => void;
    onInsertParagraphAbove: () => void;
    onInsertParagraphBelow: () => void;
  };
  onDeleteHr?: () => void;
  onInspectSymbol?: () => void;
  onFindReferences?: () => void;
  onOpenBitCalculator?: () => void;
  table?: ProseTableMenuHandlers | null;
}

export function buildProseContextMenu(opts: ProseContextMenuOptions): ContextMenuEntry[] {
  const { context: ctx } = opts;
  const onHr = ctx.block.kind === "horizontal_rule";
  const hasSel = ctx.hasRangeSelection;

  // Zone 1: Top 4-icon Clipboard & Delete Strip (Typora signature)
  const items: ContextMenuEntry[] = [
    {
      kind: "icon-row",
      id: "edit-strip",
      columns: 4,
      buttons: [
        {
          id: "edit-cut",
          label: "剪切",
          shortcut: "Ctrl+X",
          icon: "cut",
          disabled: !hasSel && !onHr,
          run: opts.core.onCut,
        },
        {
          id: "edit-copy",
          label: "复制",
          shortcut: "Ctrl+C",
          icon: "copy",
          disabled: !hasSel && !onHr,
          run: opts.core.onCopy,
        },
        {
          id: "edit-paste",
          label: "粘贴",
          shortcut: "Ctrl+V",
          icon: "paste",
          run: opts.core.onPaste,
        },
        {
          id: "edit-delete",
          label: "删除",
          shortcut: "Delete",
          icon: "delete",
          danger: true,
          disabled: !opts.core.canDelete,
          run: opts.core.onDelete,
        },
      ],
    },
    // Zone 2: Copy / Paste As cascading submenu
    {
      id: "copy-paste-as",
      label: "复制 / 粘贴为...",
      submenu: [
        {
          id: "copy-as-md",
          label: "复制为 Markdown",
          shortcut: "Ctrl+Shift+C",
          disabled: !hasSel,
          run: opts.copyPasteAs.onCopyMarkdown,
        },
        {
          id: "copy-as-html",
          label: "复制为 HTML 代码",
          disabled: !hasSel,
          run: opts.copyPasteAs.onCopyHtml,
        },
        {
          id: "copy-as-simplified",
          label: "复制内容并简化格式",
          disabled: !hasSel,
          run: opts.copyPasteAs.onCopySimplified,
        },
        {
          id: "copy-as-plain",
          label: "复制为纯文本",
          disabled: !hasSel,
          run: opts.copyPasteAs.onCopyPlainText,
        },
        {
          id: "paste-as-plain",
          label: "粘贴为纯文本",
          shortcut: "Ctrl+Shift+V",
          dividerBefore: true,
          run: opts.copyPasteAs.onPastePlainText,
        },
      ],
    },
    // Zone 3: 2x4 Inline Marks + Block Container Icon Grid
    {
      kind: "icon-row",
      id: "format-inline",
      columns: 4,
      dividerBefore: true,
      buttons: [
        {
          id: "fmt-bold",
          label: "加粗",
          shortcut: "Ctrl+B",
          icon: "bold",
          active: ctx.activeMarks.strong,
          disabled: onHr,
          run: opts.format.onBold,
        },
        {
          id: "fmt-italic",
          label: "斜体",
          shortcut: "Ctrl+I",
          icon: "italic",
          active: ctx.activeMarks.em,
          disabled: onHr,
          run: opts.format.onItalic,
        },
        {
          id: "fmt-code",
          label: "行内代码",
          shortcut: "Ctrl+`",
          icon: "code",
          active: ctx.activeMarks.code,
          disabled: onHr,
          run: opts.format.onInlineCode,
        },
        {
          id: "fmt-link",
          label: opts.existingLinkHref ? "编辑链接" : "添加链接",
          shortcut: "Ctrl+Shift+L",
          icon: "link",
          active: ctx.activeMarks.link || Boolean(opts.existingLinkHref),
          disabled: onHr,
          run: opts.format.onEditLink,
        },
      ],
    },
    {
      kind: "icon-row",
      id: "format-block",
      columns: 4,
      buttons: [
        {
          id: "blk-quote",
          label: "引用",
          shortcut: "Ctrl+Shift+>",
          icon: "quote",
          active: ctx.inBlockquote,
          disabled: !ctx.canWrapBlock,
          run: opts.format.onToggleQuote,
        },
        {
          id: "blk-ol",
          label: "有序列表",
          icon: "ordered-list",
          active: ctx.listKind === "ordered",
          disabled: !ctx.canWrapBlock,
          run: opts.format.onToggleOrderedList,
        },
        {
          id: "blk-ul",
          label: "无序列表",
          icon: "bullet-list",
          active: ctx.listKind === "bullet",
          disabled: !ctx.canWrapBlock,
          run: opts.format.onToggleBulletList,
        },
        {
          id: "blk-task",
          label: "任务列表",
          icon: "task-list",
          active: ctx.listKind === "task",
          disabled: !ctx.canWrapBlock,
          run: opts.format.onToggleTaskList,
        },
      ],
    },
  ];

  // Contextual Link / EMDE Engineering Superpowers (appear ONLY when right-clicking relevant tokens)
  let addedContextSection = false;
  if (opts.existingLinkHref && opts.format.onOpenLink) {
    items.push({
      id: "fmt-open-link",
      label: "打开链接",
      shortcut: "Ctrl+单击",
      dividerBefore: true,
      run: opts.format.onOpenLink,
    });
    addedContextSection = true;
    if (opts.format.onRemoveLink) {
      items.push({
        id: "fmt-unlink",
        label: "移除链接",
        run: opts.format.onRemoveLink,
      });
    }
  } else if (opts.existingLinkHref && opts.format.onRemoveLink) {
    items.push({
      id: "fmt-unlink",
      label: "移除链接",
      dividerBefore: true,
      run: opts.format.onRemoveLink,
    });
    addedContextSection = true;
  }

  if (opts.onInspectSymbol || opts.onFindReferences || opts.onOpenBitCalculator) {
    if (opts.onInspectSymbol) {
      items.push({
        id: "prose-inspect-symbol",
        label: "在侧栏查看",
        shortcut: "Ctrl+单击",
        dividerBefore: !addedContextSection,
        run: opts.onInspectSymbol,
      });
      addedContextSection = true;
    }
    if (opts.onFindReferences) {
      items.push({
        id: "find-references",
        label: "查找引用",
        shortcut: "Shift+F12",
        dividerBefore: !addedContextSection,
        run: opts.onFindReferences,
      });
      addedContextSection = true;
    }
    if (opts.onOpenBitCalculator) {
      items.push({
        id: "prose-bit-calc",
        label: "位域计算",
        shortcut: "Ctrl+单击",
        dividerBefore: !addedContextSection,
        run: opts.onOpenBitCalculator,
      });
      addedContextSection = true;
    }
  }

  // Zone 4: Dynamic Context-Aware Block Submenu (Heading/Paragraph | Table | Horizontal Rule)
  if (ctx.block.kind === "table" && opts.table) {
    items.push({
      id: "block-table",
      label: "表格",
      dividerBefore: true,
      submenu: [
        { id: "tbl-row-before", label: "上方插入行", run: opts.table.onAddRowBefore },
        {
          id: "tbl-row-after",
          label: "下方插入行",
          shortcut: "Ctrl+Enter",
          run: opts.table.onAddRowAfter,
        },
        { id: "tbl-col-before", label: "左侧插入列", run: opts.table.onAddColBefore },
        { id: "tbl-col-after", label: "右侧插入列", run: opts.table.onAddColAfter },
        {
          id: "tbl-move-row-up",
          label: "上移该行",
          shortcut: "Alt+↑",
          dividerBefore: true,
          disabled: !ctx.canMoveRowUp,
          run: opts.table.onMoveRowUp,
        },
        {
          id: "tbl-move-row-down",
          label: "下移该行",
          shortcut: "Alt+↓",
          disabled: !ctx.canMoveRowDown,
          run: opts.table.onMoveRowDown,
        },
        {
          id: "tbl-move-col-left",
          label: "左移该列",
          shortcut: "Alt+←",
          disabled: !ctx.canMoveColLeft,
          run: opts.table.onMoveColLeft,
        },
        {
          id: "tbl-move-col-right",
          label: "右移该列",
          shortcut: "Alt+→",
          disabled: !ctx.canMoveColRight,
          run: opts.table.onMoveColRight,
        },
        {
          id: "tbl-del-row",
          label: "删除行",
          shortcut: "Ctrl+Shift+⌫",
          dividerBefore: true,
          run: opts.table.onDeleteRow,
        },
        { id: "tbl-del-col", label: "删除列", run: opts.table.onDeleteCol },
        {
          id: "tbl-copy",
          label: "复制表格",
          dividerBefore: true,
          run: opts.table.onCopyTable,
        },
        {
          id: "tbl-format",
          label: "格式化表格源码",
          run: opts.table.onFormatTable,
        },
        {
          id: "tbl-del",
          label: "删除表格",
          danger: true,
          dividerBefore: true,
          run: opts.table.onDeleteTable,
        },
      ],
    });
  } else if (ctx.block.kind === "horizontal_rule") {
    items.push({
      id: "block-hr",
      label: "水平分割线",
      dividerBefore: true,
      submenu: [
        { id: "hr-para-above", label: "段落（上方）", run: opts.insert.onInsertParagraphAbove },
        { id: "hr-para-below", label: "段落（下方）", run: opts.insert.onInsertParagraphBelow },
        ...(opts.onDeleteHr
          ? [
              {
                id: "hr-delete",
                label: "删除分割线",
                danger: true,
                dividerBefore: true,
                run: opts.onDeleteHr,
              },
            ]
          : []),
      ],
    });
  } else {
    const activeHeadingLevel = ctx.block.kind === "heading" ? ctx.block.level : null;
    const blockLabel = activeHeadingLevel ? HEADING_LABELS[activeHeadingLevel] : "段落";
    const headingLevels: HeadingLevel[] = [1, 2, 3, 4, 5, 6];
    items.push({
      id: "block-paragraph",
      label: blockLabel,
      dividerBefore: true,
      submenu: [
        ...headingLevels.map((lvl) => ({
          id: `blk-h${lvl}`,
          label: HEADING_LABELS[lvl],
          shortcut: `Ctrl+${lvl}`,
          checked: activeHeadingLevel === lvl,
          run: () => opts.format.onSetHeading(lvl),
        })),
        {
          id: "blk-paragraph",
          label: "段落",
          shortcut: "Ctrl+Shift+0",
          dividerBefore: true,
          checked: activeHeadingLevel === null,
          run: opts.format.onSetParagraph,
        },
      ],
    });
  }

  // Extra inline format submenu (Strikethrough / Underline / Highlight / Clear Format)
  if (!onHr) {
    items.push({
      id: "format-more",
      label: "格式",
      submenu: [
        {
          id: "fmt-strike",
          label: "删除线",
          shortcut: "Alt+Shift+5",
          checked: ctx.activeMarks.strike,
          run: opts.format.onStrike,
        },
        {
          id: "fmt-underline",
          label: "下划线",
          shortcut: "Ctrl+U",
          checked: ctx.activeMarks.underline,
          run: opts.format.onUnderline,
        },
        {
          id: "fmt-highlight",
          label: "高亮",
          shortcut: "==",
          checked: ctx.activeMarks.highlight,
          run: opts.format.onHighlight,
        },
        ...(opts.format.onSup
          ? [
              {
                id: "fmt-sup",
                label: "上标",
                shortcut: "Ctrl+.",
                checked: Boolean(ctx.activeMarks.sup),
                run: opts.format.onSup,
              } as ContextMenuEntry,
            ]
          : []),
        ...(opts.format.onSub
          ? [
              {
                id: "fmt-sub",
                label: "下标",
                shortcut: "Ctrl+,",
                checked: Boolean(ctx.activeMarks.sub),
                run: opts.format.onSub,
              } as ContextMenuEntry,
            ]
          : []),
        {
          id: "fmt-clear",
          label: "清除格式",
          dividerBefore: true,
          run: opts.format.onClearFormat,
        },
      ],
    });
  }

  // Zone 5: Context-Sensitive Insert Submenu
  const insertSubmenu: ContextMenuEntry[] = ctx.canInsertBlock
    ? [
        {
          id: "ins-image",
          label: "图像",
          shortcut: "Ctrl+Shift+I",
          run: opts.insert.onInsertImage,
        },
        {
          id: "ins-footnote",
          label: "脚注",
          dividerBefore: true,
          run: () => opts.insert.onInsertBlock("footnote"),
        },
        {
          id: "ins-link-ref",
          label: "链接引用",
          run: () => opts.insert.onInsertBlock("link_ref"),
        },
        {
          id: "ins-hr",
          label: "水平分割线",
          run: () => opts.insert.onInsertBlock("hr"),
        },
        {
          id: "ins-table",
          label: "表格",
          shortcut: "Ctrl+T",
          run: () => opts.insert.onInsertBlock("table"),
        },
        {
          id: "ins-code",
          label: "代码块",
          shortcut: "Ctrl+Shift+K",
          run: () => opts.insert.onInsertBlock("code_block"),
        },
        {
          id: "ins-math",
          label: "公式块",
          shortcut: "Ctrl+Shift+M",
          run: () => opts.insert.onInsertBlock("math_block"),
        },
        {
          id: "ins-toc",
          label: "内容目录",
          run: () => opts.insert.onInsertBlock("toc"),
        },
        {
          id: "ins-frontmatter",
          label: "YAML Front Matter",
          run: () => opts.insert.onInsertBlock("frontmatter"),
        },
        {
          id: "ins-mermaid",
          label: "Mermaid 图表",
          dividerBefore: true,
          run: () => opts.insert.onInsertBlock("mermaid"),
        },
        {
          id: "ins-html",
          label: "HTML 交互沙箱",
          run: () => opts.insert.onInsertBlock("html_sandbox"),
        },
        {
          id: "ins-para-above",
          label: "段落（上方）",
          dividerBefore: true,
          run: opts.insert.onInsertParagraphAbove,
        },
        {
          id: "ins-para-below",
          label: "段落（下方）",
          run: opts.insert.onInsertParagraphBelow,
        },
      ]
    : [
        {
          id: "ins-image",
          label: "图像",
          shortcut: "Ctrl+Shift+I",
          run: opts.insert.onInsertImage,
        },
        {
          id: "ins-para-above",
          label: "段落（上方）",
          dividerBefore: true,
          run: opts.insert.onInsertParagraphAbove,
        },
        {
          id: "ins-para-below",
          label: "段落（下方）",
          run: opts.insert.onInsertParagraphBelow,
        },
      ];

  items.push({
    id: "insert-menu",
    label: "插入",
    submenu: insertSubmenu,
  });

  return items;
}

export interface ChipContextMenuOptions {
  copyLabel?: string;
  editLabel?: string;
  onCopy: () => void;
  onCut: () => void;
  onDelete: () => void;
  onEdit?: () => void;
  extras?: ContextMenuAction[];
}

export function buildChipContextMenu(opts: ChipContextMenuOptions): ContextMenuEntry[] {
  const items: ContextMenuEntry[] = [
    {
      kind: "icon-row",
      id: "edit-strip",
      columns: 3,
      buttons: [
        {
          id: "chip-cut",
          label: "剪切",
          shortcut: "Ctrl+X",
          icon: "cut",
          run: opts.onCut,
        },
        {
          id: "chip-copy",
          label: opts.copyLabel || "复制",
          shortcut: "Ctrl+C",
          icon: "copy",
          run: opts.onCopy,
        },
        {
          id: "chip-delete",
          label: "删除",
          shortcut: "Delete",
          icon: "delete",
          danger: true,
          run: opts.onDelete,
        },
      ],
    },
  ];

  if (opts.onEdit) {
    items.push({
      id: "chip-edit",
      label: opts.editLabel || "编辑",
      shortcut: "双击",
      dividerBefore: true,
      run: opts.onEdit,
    });
  }

  if (opts.extras && opts.extras.length > 0) {
    opts.extras.forEach((act, idx) => {
      items.push({
        ...act,
        dividerBefore: idx === 0 ? !opts.onEdit : act.dividerBefore,
      });
    });
  }

  return items;
}

export interface CodeBlockContextMenuOptions {
  showingPreview: boolean;
  readOnly?: boolean;
  core: TextEditCoreHandlers;
  collapsed: boolean;
  isPreviewable: boolean;
  isHtmlOrSvg: boolean;
  f8Term: string | null;
  isF8TermActive?: boolean;
  hasF8Highlights: boolean;
  onCopyAll: () => void;
  onCopyPath?: () => void;
  onToggleCollapse?: () => void;
  wrapped?: boolean;
  onToggleWrap?: () => void;
  isAsciiDiagram?: boolean;
  diagramFit?: boolean;
  onToggleDiagramFit?: () => void;
  onExpandDiagram?: () => void;
  onTogglePreview?: () => void;
  onExtractDiagram?: () => void;
  darkAdaptLabel?: string;
  onToggleDarkAdapt?: () => void;
  onToggleF8Term: (term: string, clearOnly?: boolean) => void;
  onClearAllF8: () => void;
  onInspectSymbol?: (term: string) => void;
  onFindReferences?: () => void;
  onOpenBitCalculator?: () => void;
  hasDrift?: boolean;
  onToggleDriftDiff?: () => void;
  hasHistory?: boolean;
  onClearHistory?: () => void;
}

export function buildCodeBlockContextMenu(opts: CodeBlockContextMenuOptions): ContextMenuEntry[] {
  const items: ContextMenuEntry[] = opts.showingPreview
    ? []
    : opts.readOnly
    ? buildReadOnlyEditCore({
        hasSelection: opts.core.hasSelection,
        onCopy: opts.core.onCopy,
        onSelectAll: opts.core.onSelectAll,
      })
    : buildTextEditCore(opts.core);

  items.push({
    id: "copy-block",
    label: "复制全部",
    dividerBefore: items.length > 0,
    run: opts.onCopyAll,
  });

  if (opts.onCopyPath) {
    items.push({
      id: "copy-path",
      label: "复制路径",
      run: opts.onCopyPath,
    });
  }

  if (opts.onToggleCollapse) {
    items.push({
      id: "toggle-collapse",
      label: opts.collapsed ? "展开" : "折叠",
      run: opts.onToggleCollapse,
    });
  }

  if (opts.isAsciiDiagram && opts.onToggleDiagramFit) {
    items.push({
      id: "toggle-diagram-fit",
      label: "适应宽度",
      checked: opts.diagramFit ? true : undefined,
      run: opts.onToggleDiagramFit,
    });
  }

  if (opts.isAsciiDiagram && opts.onExpandDiagram) {
    items.push({
      id: "expand-diagram",
      label: "全屏预览",
      run: opts.onExpandDiagram,
    });
  }

  if (opts.isPreviewable && opts.onTogglePreview) {
    items.push({
      id: "toggle-preview",
      label: opts.showingPreview ? "源码" : "预览",
      run: opts.onTogglePreview,
    });
  }

  if (opts.isHtmlOrSvg && opts.onExtractDiagram) {
    items.push({
      id: "extract",
      label: "抽离",
      run: opts.onExtractDiagram,
    });
  }

  if (opts.onToggleDarkAdapt) {
    items.push({
      id: "toggle-dark-adapt",
      label: opts.darkAdaptLabel || "暗色适配",
      run: opts.onToggleDarkAdapt,
    });
  }

  if (opts.hasDrift && opts.onToggleDriftDiff) {
    items.push({
      id: "drift-diff",
      label: "对比漂移",
      dividerBefore: true,
      run: opts.onToggleDriftDiff,
    });
  }

  const hasInspect = Boolean(opts.onInspectSymbol);
  if (hasInspect) {
    const term = opts.f8Term ?? "";
    items.push({
      id: "inspect-symbol",
      label: "在侧栏查看",
      shortcut: "Ctrl+单击",
      dividerBefore: !opts.hasDrift,
      run: () => opts.onInspectSymbol?.(term),
    });
  }

  if (opts.onFindReferences) {
    items.push({
      id: "find-references",
      label: "查找引用",
      shortcut: "Shift+F12",
      dividerBefore: !hasInspect && !opts.hasDrift,
      run: opts.onFindReferences,
    });
  }

  if (opts.onOpenBitCalculator) {
    items.push({
      id: "code-bit-calc",
      label: "位域计算",
      shortcut: "Ctrl+单击",
      dividerBefore: !hasInspect && !opts.onFindReferences && !opts.hasDrift,
      run: opts.onOpenBitCalculator,
    });
  }

  if (opts.f8Term) {
    const term = opts.f8Term;
    items.push({
      id: "f8-toggle",
      label: opts.isF8TermActive ? "切换颜色" : "高亮",
      shortcut: "F8",
      dividerBefore: true,
      run: () => opts.onToggleF8Term(term, false),
    });
    if (opts.isF8TermActive) {
      items.push({
        id: "f8-cancel-term",
        label: "取消高亮",
        shortcut: "Shift+F8",
        run: () => opts.onToggleF8Term(term, true),
      });
    }
  }

  if (opts.onToggleWrap) {
    items.push({
      id: "toggle-wrap",
      label: "自动折行",
      checked: opts.wrapped ? true : undefined,
      dividerBefore: !opts.f8Term,
      run: opts.onToggleWrap,
    });
  }

  if (opts.hasF8Highlights) {
    items.push({
      id: "f8-clear",
      label: "清除全部高亮",
      dividerBefore: !opts.f8Term && !opts.onToggleWrap,
      run: opts.onClearAllF8,
    });
  }

  if (opts.onClearHistory) {
    items.push({
      id: "clear-history",
      label: "清空历史",
      disabled: !opts.hasHistory,
      dividerBefore: !opts.onToggleWrap && !opts.hasF8Highlights,
      run: opts.onClearHistory,
    });
  }

  return items;
}

export interface SourceContextMenuOptions {
  core: TextEditCoreHandlers;
  hasSelection: boolean;
  onWrapSyntax: (prefix: string, suffix: string) => void;
}

export function buildSourceContextMenu(opts: SourceContextMenuOptions): ContextMenuEntry[] {
  const items: ContextMenuEntry[] = buildTextEditCore(opts.core);
  items.push(
    {
      kind: "icon-row",
      id: "format-inline",
      columns: 4,
      dividerBefore: true,
      buttons: [
        {
          id: "src-bold",
          label: "加粗",
          shortcut: "Ctrl+B",
          icon: "bold",
          disabled: !opts.hasSelection,
          run: () => opts.onWrapSyntax("**", "**"),
        },
        {
          id: "src-italic",
          label: "斜体",
          shortcut: "Ctrl+I",
          icon: "italic",
          disabled: !opts.hasSelection,
          run: () => opts.onWrapSyntax("*", "*"),
        },
        {
          id: "src-code",
          label: "行内代码",
          shortcut: "Ctrl+`",
          icon: "code",
          disabled: !opts.hasSelection,
          run: () => opts.onWrapSyntax("`", "`"),
        },
        {
          id: "src-link",
          label: "包裹链接",
          shortcut: "Ctrl+L",
          icon: "link",
          disabled: !opts.hasSelection,
          run: () => opts.onWrapSyntax("[", "](https://)"),
        },
      ],
    },
    {
      id: "src-strike",
      label: "删除线",
      shortcut: "Alt+Shift+5",
      disabled: !opts.hasSelection,
      run: () => opts.onWrapSyntax("~~", "~~"),
    }
  );
  return items;
}

export interface ReadOnlyProseContextMenuOptions {
  hasSelection: boolean;
  onCopy: () => void;
  onSelectAll: () => void;
  trackSymbolLabel?: string;
  onTrackSymbol?: () => void;
  onFindReferences?: () => void;
  onOpenBitCalculator?: () => void;
  onOpenLink?: () => void;
}

export function buildReadOnlyProseContextMenu(
  opts: ReadOnlyProseContextMenuOptions
): ContextMenuEntry[] {
  const items: ContextMenuEntry[] = buildReadOnlyEditCore({
    hasSelection: opts.hasSelection,
    onCopy: opts.onCopy,
    onSelectAll: opts.onSelectAll,
  });

  const extras: ContextMenuAction[] = [];
  if (opts.trackSymbolLabel && opts.onTrackSymbol) {
    extras.push({
      id: "inspect-symbol",
      label: opts.trackSymbolLabel,
      run: opts.onTrackSymbol,
    });
  }
  if (opts.onFindReferences) {
    extras.push({
      id: "find-refs",
      label: "查找引用",
      shortcut: "Shift+F12",
      run: opts.onFindReferences,
    });
  }
  if (opts.onOpenBitCalculator) {
    extras.push({
      id: "bit-calc",
      label: "位计算器",
      run: opts.onOpenBitCalculator,
    });
  }
  if (opts.onOpenLink) {
    extras.push({
      id: "open-link",
      label: "打开链接",
      run: opts.onOpenLink,
    });
  }
  extras.forEach((act, idx) => {
    items.push({ ...act, dividerBefore: idx === 0 });
  });
  return items;
}

export interface FileTreeContextMenuOptions {
  isDir: boolean;
  onNewFile?: () => void;
  onNewDir?: () => void;
  onRevealInExplorer?: () => void;
  onCopyFullPath?: () => void;
  onRename: () => void;
  onDelete: () => void;
}

export function buildFileTreeContextMenu(opts: FileTreeContextMenuOptions): ContextMenuEntry[] {
  const stripButtons: ContextMenuIconButton[] = [];
  if (opts.isDir && opts.onNewFile) {
    stripButtons.push({
      id: "tree-new-file",
      label: "新建文档",
      icon: "file-plus",
      run: opts.onNewFile,
    });
  }
  if (opts.isDir && opts.onNewDir) {
    stripButtons.push({
      id: "tree-new-dir",
      label: "新建文件夹",
      icon: "folder-plus",
      run: opts.onNewDir,
    });
  }
  if (!opts.isDir && opts.onCopyFullPath) {
    stripButtons.push({
      id: "tree-copy-full-path",
      label: "复制完整路径",
      icon: "copy",
      run: opts.onCopyFullPath,
    });
  }
  stripButtons.push(
    {
      id: "tree-rename",
      label: "重命名",
      icon: "edit",
      run: opts.onRename,
    },
    {
      id: "tree-delete",
      label: "删除",
      icon: "delete",
      danger: true,
      run: opts.onDelete,
    }
  );

  const items: ContextMenuEntry[] = [
    {
      kind: "icon-row",
      id: "tree-strip",
      columns: stripButtons.length,
      buttons: stripButtons,
    },
  ];

  const locationActions: ContextMenuAction[] = [];
  if (opts.onRevealInExplorer) {
    locationActions.push({
      id: "tree-reveal-explorer",
      label: "在资源管理器中显示",
      run: opts.onRevealInExplorer,
    });
  }
  if (opts.isDir && opts.onCopyFullPath) {
    locationActions.push({
      id: "tree-copy-full-path",
      label: "复制完整路径",
      run: opts.onCopyFullPath,
    });
  }
  locationActions.forEach((act, idx) => {
    items.push({ ...act, dividerBefore: idx === 0 });
  });
  return items;
}

export interface StructFieldMenuOptions {
  fieldName: string;
  structName: string;
  nestedStruct?: string | null;
  onCopyFieldInfo: () => void;
  onCopyFieldName: () => void;
  onCopyStructName: () => void;
  onEnterNested?: () => void;
}

export function buildStructFieldMenu(opts: StructFieldMenuOptions): ContextMenuEntry[] {
  const items: ContextMenuEntry[] = [
    {
      id: "struct-copy-info",
      label: "复制",
      run: opts.onCopyFieldInfo,
    },
    {
      id: "struct-copy-name",
      label: "复制名称",
      run: opts.onCopyFieldName,
    },
    {
      id: "struct-copy-type",
      label: "复制结构体名",
      run: opts.onCopyStructName,
    },
  ];
  if (opts.nestedStruct && opts.onEnterNested) {
    items.push({
      id: "struct-enter-nested",
      label: "查看布局",
      dividerBefore: true,
      run: opts.onEnterNested,
    });
  }
  return items;
}

export interface TabContextMenuOptions {
  tabName: string;
  canCloseOthers: boolean;
  onCloseTab: () => void;
  onCloseOthers: () => void;
  onCopyPath: () => void;
  onCopyFullPath?: () => void;
  onRevealInExplorer?: () => void;
  onSwitchToFileFolder?: () => void;
  onSaveAs?: () => void;
  onPrint?: () => void;
}

export function buildTabContextMenu(opts: TabContextMenuOptions): ContextMenuEntry[] {
  const stripButtons: ContextMenuIconButton[] = [];
  if (opts.onRevealInExplorer) {
    stripButtons.push({
      id: "tab-reveal-explorer",
      label: "在资源管理器中显示",
      icon: "folder-open",
      run: opts.onRevealInExplorer,
    });
  }
  if (opts.onSaveAs) {
    stripButtons.push({
      id: "tab-save-as",
      label: "另存为…",
      shortcut: "Ctrl+Shift+S",
      icon: "save",
      run: opts.onSaveAs,
    });
  }
  if (opts.onPrint) {
    stripButtons.push({
      id: "tab-print",
      label: "打印 / 导出 PDF",
      shortcut: "Ctrl+P",
      icon: "printer",
      run: opts.onPrint,
    });
  }
  stripButtons.push({
    id: "tab-close",
    label: "关闭",
    shortcut: "Ctrl+W",
    icon: "close",
    danger: true,
    run: opts.onCloseTab,
  });

  const items: ContextMenuEntry[] = [];
  if (stripButtons.length >= 2) {
    items.push({
      kind: "icon-row",
      id: "tab-strip",
      columns: stripButtons.length,
      buttons: stripButtons,
    });
  } else {
    items.push({
      id: "tab-close",
      label: "关闭",
      shortcut: "Ctrl+W",
      run: opts.onCloseTab,
    });
  }

  items.push({
    id: "tab-close-others",
    label: "关闭其他",
    disabled: !opts.canCloseOthers,
    dividerBefore: stripButtons.length >= 2,
    run: opts.onCloseOthers,
  });

  if (opts.onSwitchToFileFolder) {
    items.push({
      id: "tab-switch-folder",
      label: "切换到所在目录工作区",
      dividerBefore: true,
      run: opts.onSwitchToFileFolder,
    });
  }

  items.push({
    id: "tab-copy-path",
    label: "复制路径",
    dividerBefore: !opts.onSwitchToFileFolder,
    run: opts.onCopyPath,
  });

  if (opts.onCopyFullPath) {
    items.push({
      id: "tab-copy-full-path",
      label: "复制完整路径",
      run: opts.onCopyFullPath,
    });
  }

  return items;
}
