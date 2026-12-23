import { describe, expect, it, vi } from "vitest";
import type { ContextMenuAction, ContextMenuIconRow } from "@/types/emde";
import type { ProseContextSnapshot } from "@/editor/pmCommands";
import {
  buildChipContextMenu,
  buildCodeBlockContextMenu,
  buildFileTreeContextMenu,
  buildProseContextMenu,
  buildReadOnlyProseContextMenu,
  buildSourceContextMenu,
  buildTabContextMenu,
} from "@/utils/contextMenuBuilder";

function makeBaseContext(overrides?: Partial<ProseContextSnapshot>): ProseContextSnapshot {
  return {
    hasRangeSelection: true,
    activeMarks: {
      strong: false,
      em: false,
      code: false,
      link: false,
      strike: false,
      underline: false,
      highlight: false,
    },
    block: { kind: "heading", level: 2 },
    inBlockquote: false,
    listKind: null,
    canWrapBlock: true,
    canInsertBlock: true,
    canMoveRowUp: false,
    canMoveRowDown: false,
    canMoveColLeft: false,
    canMoveColRight: false,
    ...overrides,
  };
}

function makeHandlers() {
  const noop = vi.fn();
  return {
    core: { onCut: noop, onCopy: noop, onPaste: noop, onDelete: noop, canDelete: true },
    copyPasteAs: {
      onCopyMarkdown: noop,
      onCopyHtml: noop,
      onCopySimplified: noop,
      onCopyPlainText: noop,
      onPastePlainText: noop,
    },
    format: {
      onBold: noop,
      onItalic: noop,
      onInlineCode: noop,
      onEditLink: noop,
      onStrike: noop,
      onUnderline: noop,
      onHighlight: noop,
      onClearFormat: noop,
      onToggleQuote: noop,
      onToggleOrderedList: noop,
      onToggleBulletList: noop,
      onToggleTaskList: noop,
      onSetHeading: noop,
      onSetParagraph: noop,
    },
    insert: {
      onInsertImage: noop,
      onInsertBlock: noop,
      onInsertParagraphAbove: noop,
      onInsertParagraphBelow: noop,
    },
  };
}

describe("contextMenuBuilder — Typora 5-zone hierarchical menu model", () => {
  it("builds Typora 5-zone menu for H2 heading with checked active heading level & full insert submenu", () => {
    const entries = buildProseContextMenu({
      ...makeHandlers(),
      context: makeBaseContext({
        activeMarks: {
          strong: true,
          em: false,
          code: false,
          link: false,
          strike: false,
          underline: false,
          highlight: false,
        },
      }),
      existingLinkHref: null,
    });

    const editStrip = entries[0] as ContextMenuIconRow;
    expect(editStrip.kind).toBe("icon-row");
    expect(editStrip.buttons.map((b) => b.id)).toEqual([
      "edit-cut",
      "edit-copy",
      "edit-paste",
      "edit-delete",
    ]);

    const copyAs = entries[1] as ContextMenuAction;
    expect(copyAs.id).toBe("copy-paste-as");
    expect(copyAs.submenu?.map((s) => s.id)).toEqual([
      "copy-as-md",
      "copy-as-html",
      "copy-as-simplified",
      "copy-as-plain",
      "paste-as-plain",
    ]);

    const inlineRow = entries[2] as ContextMenuIconRow;
    expect(inlineRow.buttons.find((b) => b.id === "fmt-bold")?.active).toBe(true);

    const blockMenu = entries.find((e) => e.id === "block-paragraph") as ContextMenuAction;
    expect(blockMenu.label).toBe("二级标题");
    const h2Item = blockMenu.submenu?.find((s) => s.id === "blk-h2") as ContextMenuAction;
    expect(h2Item.checked).toBe(true);

    const insertMenu = entries.find((e) => e.id === "insert-menu") as ContextMenuAction;
    expect(insertMenu.submenu?.some((s) => s.id === "ins-table")).toBe(true);
    expect(insertMenu.submenu?.some((s) => s.id === "ins-frontmatter")).toBe(true);
    expect(insertMenu.submenu?.some((s) => s.id === "ins-para-above")).toBe(true);
  });

  it("adapts dynamically inside a table: shows full table submenu and trims insert submenu to image + above/below paragraphs", () => {
    const noop = vi.fn();
    const entries = buildProseContextMenu({
      ...makeHandlers(),
      context: makeBaseContext({
        block: { kind: "table" },
        canWrapBlock: false,
        canInsertBlock: false,
        canMoveRowUp: false,
        canMoveRowDown: true,
        canMoveColLeft: true,
        canMoveColRight: false,
      }),
      existingLinkHref: null,
      table: {
        onAddRowBefore: noop,
        onAddRowAfter: noop,
        onAddColBefore: noop,
        onAddColAfter: noop,
        onMoveRowUp: noop,
        onMoveRowDown: noop,
        onMoveColLeft: noop,
        onMoveColRight: noop,
        onDeleteRow: noop,
        onDeleteCol: noop,
        onCopyTable: noop,
        onFormatTable: noop,
        onDeleteTable: noop,
      },
    });

    const blkRow = entries.find((e) => e.id === "format-block") as ContextMenuIconRow;
    expect(blkRow.buttons.every((b) => b.disabled)).toBe(true);

    const tblMenu = entries.find((e) => e.id === "block-table") as ContextMenuAction;
    expect(tblMenu.label).toBe("表格");
    expect(tblMenu.submenu?.length).toBe(13);
    expect((tblMenu.submenu?.find((s) => s.id === "tbl-move-row-up") as ContextMenuAction).disabled).toBe(true);
    expect((tblMenu.submenu?.find((s) => s.id === "tbl-move-row-down") as ContextMenuAction).disabled).toBe(false);

    const insertMenu = entries.find((e) => e.id === "insert-menu") as ContextMenuAction;
    expect(insertMenu.submenu?.map((s) => s.id)).toEqual([
      "ins-image",
      "ins-para-above",
      "ins-para-below",
    ]);
  });

  it("unifies code block, chip, source, read-only prose, file tree, and tab menus onto top icon strips", () => {
    const noop = vi.fn();
    const core = { hasSelection: false, onCut: noop, onCopy: noop, onPaste: noop, onSelectAll: noop };

    const codeMenu = buildCodeBlockContextMenu({
      showingPreview: false,
      core,
      collapsed: false,
      isPreviewable: false,
      isHtmlOrSvg: false,
      f8Term: "pulse_cnt",
      hasF8Highlights: false,
      wrapped: true,
      onCopyAll: noop,
      onToggleWrap: noop,
      onToggleF8Term: noop,
      onClearAllF8: noop,
    });
    expect((codeMenu[0] as ContextMenuIconRow).kind).toBe("icon-row");
    expect((codeMenu[0] as ContextMenuIconRow).buttons.map((b) => b.icon)).toEqual([
      "cut",
      "copy",
      "paste",
      "select-all",
    ]);
    const wrapItem = codeMenu.find((e) => e.id === "toggle-wrap") as ContextMenuAction;
    expect(wrapItem.label).toBe("自动折行");
    expect(wrapItem.checked).toBe(true);

    const chipMenu = buildChipContextMenu({
      onCopy: noop,
      onCut: noop,
      onDelete: noop,
      onEdit: noop,
    });
    expect((chipMenu[0] as ContextMenuIconRow).kind).toBe("icon-row");
    expect((chipMenu[0] as ContextMenuIconRow).buttons.map((b) => b.icon)).toEqual([
      "cut",
      "copy",
      "delete",
    ]);
    expect((chipMenu[1] as ContextMenuAction).id).toBe("chip-edit");

    const sourceMenu = buildSourceContextMenu({ core, hasSelection: true, onWrapSyntax: noop });
    expect((sourceMenu[0] as ContextMenuIconRow).id).toBe("edit-strip");
    expect((sourceMenu[1] as ContextMenuIconRow).id).toBe("format-inline");

    const roMenu = buildReadOnlyProseContextMenu({
      hasSelection: true,
      onCopy: noop,
      onSelectAll: noop,
      onFindReferences: noop,
    });
    expect((roMenu[0] as ContextMenuIconRow).buttons.map((b) => b.icon)).toEqual([
      "copy",
      "select-all",
    ]);

    const treeMenu = buildFileTreeContextMenu({
      isDir: true,
      onNewFile: noop,
      onNewDir: noop,
      onRevealInExplorer: noop,
      onCopyFullPath: noop,
      onRename: noop,
      onDelete: noop,
    });
    expect((treeMenu[0] as ContextMenuIconRow).buttons.map((b) => b.icon)).toEqual([
      "file-plus",
      "folder-plus",
      "edit",
      "delete",
    ]);

    const tabMenu = buildTabContextMenu({
      tabName: "uart.md",
      canCloseOthers: true,
      onCloseTab: noop,
      onCloseOthers: noop,
      onCopyPath: noop,
      onRevealInExplorer: noop,
      onSaveAs: noop,
      onPrint: noop,
    });
    expect((tabMenu[0] as ContextMenuIconRow).buttons.map((b) => b.icon)).toEqual([
      "folder-open",
      "save",
      "printer",
      "close",
    ]);
  });
});
