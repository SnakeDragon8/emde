import type { ContextMenuAction } from "@/types/emde";

export interface TextEditCoreHandlers {
  hasSelection: boolean;
  onCut: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onSelectAll: () => void;
}

export function buildTextEditCore(h: TextEditCoreHandlers): ContextMenuAction[] {
  return [
    {
      id: "edit-cut",
      label: "剪切",
      shortcut: "Ctrl+X",
      disabled: !h.hasSelection,
      run: h.onCut,
    },
    {
      id: "edit-copy",
      label: "复制",
      shortcut: "Ctrl+C",
      disabled: !h.hasSelection,
      run: h.onCopy,
    },
    {
      id: "edit-paste",
      label: "粘贴",
      shortcut: "Ctrl+V",
      run: h.onPaste,
    },
    {
      id: "edit-select-all",
      label: "全选",
      shortcut: "Ctrl+A",
      run: h.onSelectAll,
    },
  ];
}

export interface ProseContextMenuOptions {
  core: TextEditCoreHandlers;
  hasRangeSelection: boolean;
  existingLinkHref: string | null;
  onBold: () => void;
  onItalic: () => void;
  onStrike: () => void;
  onHighlight?: () => void;
  onUnderline?: () => void;
  onInlineCode: () => void;
  onOpenLink?: () => void;
  onEditLink: () => void;
  onRemoveLink?: () => void;
  onInspectSymbol?: () => void;
  onFindReferences?: () => void;
  onOpenBitCalculator?: () => void;
  table?: {
    onAddRow: () => void;
    onAddCol: () => void;
    onDeleteRow: () => void;
    onDeleteCol: () => void;
    onDeleteTable: () => void;
  } | null;
}

export function buildProseContextMenu(opts: ProseContextMenuOptions): ContextMenuAction[] {
  const items = buildTextEditCore(opts.core);

  if (opts.hasRangeSelection) {
    items.push(
      {
        id: "fmt-bold",
        label: "加粗",
        shortcut: "Ctrl+B",
        dividerBefore: true,
        run: opts.onBold,
      },
      {
        id: "fmt-italic",
        label: "斜体",
        shortcut: "Ctrl+I",
        run: opts.onItalic,
      },
      {
        id: "fmt-strike",
        label: "删除线",
        shortcut: "Alt+Shift+5",
        run: opts.onStrike,
      },
      ...(opts.onUnderline
        ? [
            {
              id: "fmt-underline",
              label: "下划线",
              shortcut: "Ctrl+U",
              run: opts.onUnderline,
            },
          ]
        : []),
      ...(opts.onHighlight
        ? [
            {
              id: "fmt-highlight",
              label: "高亮",
              shortcut: "==",
              run: opts.onHighlight,
            },
          ]
        : []),
      {
        id: "fmt-code",
        label: "行内代码",
        shortcut: "Ctrl+`",
        run: opts.onInlineCode,
      },
      ...(opts.existingLinkHref && opts.onOpenLink
        ? [
            {
              id: "fmt-open-link",
              label: "打开链接",
              shortcut: "Ctrl+单击",
              dividerBefore: true,
              run: opts.onOpenLink,
            },
          ]
        : []),
      {
        id: "fmt-link",
        label: opts.existingLinkHref ? "编辑链接" : "添加链接",
        dividerBefore: !(opts.existingLinkHref && opts.onOpenLink),
        run: opts.onEditLink,
      }
    );
    if (opts.existingLinkHref && opts.onRemoveLink) {
      items.push({
        id: "fmt-unlink",
        label: "移除链接",
        run: opts.onRemoveLink,
      });
    }
  } else if (opts.existingLinkHref) {
    if (opts.onOpenLink) {
      items.push({
        id: "fmt-open-link",
        label: "打开链接",
        shortcut: "Ctrl+单击",
        dividerBefore: true,
        run: opts.onOpenLink,
      });
    }
    items.push({
      id: "fmt-link",
      label: "编辑链接",
      dividerBefore: !opts.onOpenLink,
      run: opts.onEditLink,
    });
    if (opts.onRemoveLink) {
      items.push({
        id: "fmt-unlink",
        label: "移除链接",
        run: opts.onRemoveLink,
      });
    }
  }

  if (opts.onInspectSymbol || opts.onFindReferences || opts.onOpenBitCalculator) {
    if (opts.onInspectSymbol) {
      items.push({
        id: "prose-inspect-symbol",
        label: "在侧栏查看",
        shortcut: "Ctrl+单击",
        dividerBefore: true,
        run: opts.onInspectSymbol,
      });
    }
    if (opts.onFindReferences) {
      items.push({
        id: "find-references",
        label: "查找引用",
        shortcut: "Shift+F12",
        dividerBefore: !opts.onInspectSymbol,
        run: opts.onFindReferences,
      });
    }
    if (opts.onOpenBitCalculator) {
      items.push({
        id: "prose-bit-calc",
        label: "位域计算",
        shortcut: "Ctrl+单击",
        dividerBefore: !opts.onInspectSymbol && !opts.onFindReferences,
        run: opts.onOpenBitCalculator,
      });
    }
  }

  if (opts.table) {
    items.push(
      {
        id: "tbl-add-row",
        label: "下方插入行",
        dividerBefore: true,
        run: opts.table.onAddRow,
      },
      {
        id: "tbl-add-col",
        label: "右侧插入列",
        run: opts.table.onAddCol,
      },
      {
        id: "tbl-del-row",
        label: "删除当前行",
        dividerBefore: true,
        run: opts.table.onDeleteRow,
      },
      {
        id: "tbl-del-col",
        label: "删除当前列",
        run: opts.table.onDeleteCol,
      },
      {
        id: "tbl-del",
        label: "删除表格",
        danger: true,
        dividerBefore: true,
        run: opts.table.onDeleteTable,
      }
    );
  }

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

export function buildChipContextMenu(opts: ChipContextMenuOptions): ContextMenuAction[] {
  const items: ContextMenuAction[] = [
    {
      id: "chip-copy",
      label: opts.copyLabel || "复制",
      shortcut: "Ctrl+C",
      run: opts.onCopy,
    },
    {
      id: "chip-cut",
      label: "剪切",
      shortcut: "Ctrl+X",
      run: opts.onCut,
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

  items.push({
    id: "chip-delete",
    label: "删除",
    danger: true,
    dividerBefore: true,
    run: opts.onDelete,
  });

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

export function buildCodeBlockContextMenu(opts: CodeBlockContextMenuOptions): ContextMenuAction[] {
  const items: ContextMenuAction[] = opts.showingPreview
    ? []
    : opts.readOnly
    ? [
        {
          id: "edit-copy",
          label: "复制",
          shortcut: "Ctrl+C",
          disabled: !opts.core.hasSelection,
          run: opts.core.onCopy,
        },
        {
          id: "edit-select-all",
          label: "全选",
          shortcut: "Ctrl+A",
          run: opts.core.onSelectAll,
        },
      ]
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

  if (opts.onToggleCollapse) items.push({
    id: "toggle-collapse",
    label: opts.collapsed ? "展开" : "折叠",
    run: opts.onToggleCollapse,
  });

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
      label: opts.wrapped ? "取消自动折行" : "自动折行",
      dividerBefore: !opts.f8Term,
      run: opts.onToggleWrap,
    });
  }

  if (opts.hasF8Highlights) {
    items.push({
      id: "f8-clear",
      label: "清除全部高亮",
      dividerBefore: !opts.f8Term,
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

export function buildSourceContextMenu(opts: SourceContextMenuOptions): ContextMenuAction[] {
  const items = buildTextEditCore(opts.core);
  if (opts.hasSelection) {
    items.push(
      {
        id: "src-bold",
        label: "加粗",
        shortcut: "Ctrl+B",
        dividerBefore: true,
        run: () => opts.onWrapSyntax("**", "**"),
      },
      {
        id: "src-italic",
        label: "斜体",
        shortcut: "Ctrl+I",
        run: () => opts.onWrapSyntax("*", "*"),
      },
      {
        id: "src-strike",
        label: "删除线",
        shortcut: "Alt+Shift+5",
        run: () => opts.onWrapSyntax("~~", "~~"),
      },
      {
        id: "src-code",
        label: "行内代码",
        shortcut: "Ctrl+`",
        run: () => opts.onWrapSyntax("`", "`"),
      },
      {
        id: "src-link",
        label: "包裹链接",
        dividerBefore: true,
        run: () => opts.onWrapSyntax("[", "](https://)"),
      }
    );
  }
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

export function buildStructFieldMenu(opts: StructFieldMenuOptions): ContextMenuAction[] {
  const items: ContextMenuAction[] = [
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

export function buildTabContextMenu(opts: TabContextMenuOptions): ContextMenuAction[] {
  const items: ContextMenuAction[] = [
    {
      id: "tab-close",
      label: "关闭",
      shortcut: "Ctrl+W",
      run: opts.onCloseTab,
    },
    {
      id: "tab-close-others",
      label: "关闭其他",
      disabled: !opts.canCloseOthers,
      run: opts.onCloseOthers,
    },
  ];
  if (opts.onSwitchToFileFolder) {
    items.push({
      id: "tab-switch-folder",
      label: "切换到所在目录工作区",
      dividerBefore: true,
      run: opts.onSwitchToFileFolder,
    });
  }
  if (opts.onRevealInExplorer) {
    items.push({
      id: "tab-reveal-explorer",
      label: "在资源管理器中显示",
      dividerBefore: !opts.onSwitchToFileFolder,
      run: opts.onRevealInExplorer,
    });
  }
  items.push({
    id: "tab-copy-path",
    label: "复制路径",
    dividerBefore: !opts.onSwitchToFileFolder && !opts.onRevealInExplorer,
    run: opts.onCopyPath,
  });
  if (opts.onCopyFullPath) {
    items.push({
      id: "tab-copy-full-path",
      label: "复制完整路径",
      run: opts.onCopyFullPath,
    });
  }
  if (opts.onSaveAs) {
    items.push({
      id: "tab-save-as",
      label: "另存为…",
      shortcut: "Ctrl+Shift+S",
      dividerBefore: true,
      run: opts.onSaveAs,
    });
  }
  if (opts.onPrint) {
    items.push({
      id: "tab-print",
      label: "打印 / 导出 PDF",
      shortcut: "Ctrl+P",
      dividerBefore: !opts.onSaveAs,
      run: opts.onPrint,
    });
  }
  return items;
}
