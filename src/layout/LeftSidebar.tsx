import { markdownPath } from "@/services/fileLanguage";
import React, { useEffect, useRef, useState } from "react";
import {
  ChevronRight,
  FileCode2,
  FilePlus,
  FileText,
  Folder,
  FolderPlus,
  FolderTree,
  ListTree,
  Trash2,
  X,
} from "lucide-react";
import type {
  ContextMenuEntry,
  F8HighlightEntry,
  OutlineItem,
  TreeNode,
} from "@/types/emde";
import { buildFileTreeContextMenu } from "@/utils/contextMenuBuilder";

interface LeftSidebarProps {
  width: number;
  tree: TreeNode[];
  activeRelPath: string | null;
  outline: OutlineItem[];
  activeOutlineId: string | null;
  f8Highlights: F8HighlightEntry[];
  onOpenFile: (relPath: string) => void;
  onCreateFile: (relPath: string) => void;
  onCreateDir: (relPath: string) => void;
  onRenameEntry: (oldRelPath: string, newRelPath: string) => void;
  onDeleteEntry: (relPath: string, isDir: boolean) => void;
  onRevealInExplorer?: (relPath: string) => void;
  onCopyFullPath?: (relPath: string) => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuEntry[]) => void;
  onJumpOutline: (pos: number) => void;
  onCycleF8Term: (term: string) => void;
  onRemoveF8Term: (term: string) => void;
  onClearAllF8: () => void;
}

const OutlineRow = React.memo(function OutlineRow({ title, level, active, index, jump }: {
  title: string; level: number; active: boolean; index: number; jump: (index: number) => void;
}) {
  return (
    <button
      type="button"
      className={`emde-outline-item ${active ? "active" : ""}`}
      style={{ paddingLeft: `${10 + (level - 1) * 11}px` }}
      onClick={() => jump(index)}
    >
      <span className="emde-outline-text">{title}</span>
    </button>
  );
});

type InlineEditMode =
  | null
  | { kind: "new-file"; parentDir: string }
  | { kind: "new-dir"; parentDir: string }
  | { kind: "rename"; relPath: string; isDir: boolean };

function readOutlineHeightPref(): number {
  try {
    const n = Number(localStorage.getItem("emde:leftOutlineHeight"));
    if (!Number.isNaN(n) && n >= 110 && n <= 460) return n;
  } catch {
    // ignore
  }
  return 228;
}

interface FileTreePaneProps {
  tree: TreeNode[];
  activeRelPath: string | null;
  filesOpen: boolean;
  onToggleOpen: () => void;
  onOpenFile: (relPath: string) => void;
  onCreateFile: (relPath: string) => void;
  onCreateDir: (relPath: string) => void;
  onRenameEntry: (oldRelPath: string, newRelPath: string) => void;
  onDeleteEntry: (relPath: string, isDir: boolean) => void;
  onRevealInExplorer?: (relPath: string) => void;
  onCopyFullPath?: (relPath: string) => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuEntry[]) => void;
}

const FileTreePane: React.FC<FileTreePaneProps> = React.memo(({
  tree,
  activeRelPath,
  filesOpen,
  onToggleOpen,
  onOpenFile,
  onCreateFile,
  onCreateDir,
  onRenameEntry,
  onDeleteEntry,
  onRevealInExplorer,
  onCopyFullPath,
  onOpenContextMenu,
}) => {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({
    docs: true,
    ".emde": false,
  });
  const [editMode, setEditMode] = useState<InlineEditMode>(null);
  const [draftName, setDraftName] = useState("");

  const toggleDir = (relPath: string) => {
    setExpanded((prev) => ({ ...prev, [relPath]: !prev[relPath] }));
  };

  const startCreate = (kind: "new-file" | "new-dir", parentDir = "") => {
    if (!filesOpen) onToggleOpen();
    if (parentDir) {
      setExpanded((prev) => ({ ...prev, [parentDir]: true }));
    }
    setEditMode({ kind, parentDir });
    setDraftName(parentDir ? `${parentDir}/` : "");
  };

  const startRename = (node: TreeNode) => {
    setEditMode({ kind: "rename", relPath: node.relPath, isDir: node.isDir });
    setDraftName(node.name);
  };

  const submitEdit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftName.trim().replace(/^\/+|\/+$/g, "");
    if (!editMode || !trimmed) {
      setEditMode(null);
      setDraftName("");
      return;
    }

    if (editMode.kind === "new-file") {
      const finalPath = trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
      onCreateFile(finalPath);
    } else if (editMode.kind === "new-dir") {
      onCreateDir(trimmed);
    } else if (editMode.kind === "rename") {
      const parentParts = editMode.relPath.split("/").slice(0, -1);
      const nextRel = [...parentParts, trimmed].join("/");
      if (nextRel !== editMode.relPath) {
        onRenameEntry(editMode.relPath, nextRel);
      }
    }

    setEditMode(null);
    setDraftName("");
  };

  const openNodeMenu = (e: React.MouseEvent, node: TreeNode) => {
    e.preventDefault();
    e.stopPropagation();
    const items = buildFileTreeContextMenu({
      isDir: node.isDir,
      onNewFile: node.isDir ? () => startCreate("new-file", node.relPath) : undefined,
      onNewDir: node.isDir ? () => startCreate("new-dir", node.relPath) : undefined,
      onRevealInExplorer: onRevealInExplorer ? () => onRevealInExplorer(node.relPath) : undefined,
      onCopyFullPath: onCopyFullPath ? () => onCopyFullPath(node.relPath) : undefined,
      onRename: () => startRename(node),
      onDelete: () => onDeleteEntry(node.relPath, node.isDir),
    });
    onOpenContextMenu(e.clientX, e.clientY, items);
  };

  const renderTree = (nodes: TreeNode[], depth = 0) => {
    return nodes.map((node) => {
      const isOpen = expanded[node.relPath] ?? depth === 0;
      const isActive = !node.isDir && node.relPath === activeRelPath;
      const isRenaming = editMode?.kind === "rename" && editMode.relPath === node.relPath;

      if (isRenaming) {
        return (
          <form
            key={node.relPath}
            className="emde-new-file-form"
            style={{ paddingLeft: `${10 + depth * 13}px` }}
            onSubmit={submitEdit}
          >
            <input
              type="text"
              autoFocus
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              onBlur={() => setEditMode(null)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setEditMode(null);
              }}
            />
          </form>
        );
      }

      if (node.isDir) {
        return (
          <div key={node.relPath}>
            <button
              type="button"
              className="emde-tree-row emde-tree-dir"
              style={{ paddingLeft: `${10 + depth * 13}px` }}
              onClick={() => toggleDir(node.relPath)}
              onContextMenu={(e) => openNodeMenu(e, node)}
            >
              <ChevronRight
                size={12.5}
                className={`emde-chevron-h ${isOpen ? "is-open" : ""}`}
              />
              <Folder size={13.5} className="emde-tree-folder-icon" />
              <span className="emde-tree-label">{node.name}</span>
            </button>
            {node.children.length > 0 && (
              <div
                className={`emde-collapsible-grid ${isOpen ? "is-open" : ""}`}
                aria-hidden={!isOpen}
              >
                <div className="emde-collapsible-inner">
                  {renderTree(node.children, depth + 1)}
                </div>
              </div>
            )}
          </div>
        );
      }

      const isMd = markdownPath.test(node.name);
      return (
        <button
          key={node.relPath}
          type="button"
          className={`emde-tree-row emde-tree-file ${isActive ? "active" : ""}`}
          style={{ paddingLeft: `${24 + depth * 13}px` }}
          onClick={() => onOpenFile(node.relPath)}
          onContextMenu={(e) => openNodeMenu(e, node)}
          title={node.relPath}
        >
          {isMd ? (
            <FileText size={13.5} className="emde-tree-md-icon" />
          ) : (
            <FileCode2 size={13.5} className="emde-tree-other-icon" />
          )}
          <span className="emde-tree-label">{node.name}</span>
        </button>
      );
    });
  };

  return (
    <section
      className={`emde-sidebar-pane is-files ${filesOpen ? "is-open" : ""}`}
      style={{ flex: filesOpen ? "1 1 0" : "0 0 auto" }}
      data-testid="left-files-pane"
    >
      <div className="emde-sidebar-pane-head">
        <button
          type="button"
          className="emde-sidebar-pane-toggle"
          onClick={onToggleOpen}
          aria-expanded={filesOpen}
        >
          <ChevronRight
            size={12.5}
            className={`emde-chevron-h ${filesOpen ? "is-open" : ""}`}
          />
          <FolderTree size={13} className="emde-pane-icon" />
          <span>文件</span>
        </button>
        <div className="emde-sidebar-actions">
          <button
            type="button"
            className="emde-sidebar-action"
            onClick={() => startCreate("new-file")}
            title="新建文档"
            aria-label="新建 Markdown 文档"
          >
            <FilePlus size={13.5} />
          </button>
          <button
            type="button"
            className="emde-sidebar-action"
            onClick={() => startCreate("new-dir")}
            title="新建文件夹"
            aria-label="新建文件夹"
          >
            <FolderPlus size={13.5} />
          </button>
        </div>
      </div>

      {filesOpen && (
        <div className="emde-sidebar-pane-body emde-view-enter">
          {(editMode?.kind === "new-file" || editMode?.kind === "new-dir") && (
            <form className="emde-new-file-form" onSubmit={submitEdit}>
              <input
                type="text"
                autoFocus
                placeholder={editMode.kind === "new-file" ? "docs/note.md" : "docs/subfolder"}
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setEditMode(null);
                }}
              />
            </form>
          )}
          <div className="emde-tree-list">{renderTree(tree)}</div>
        </div>
      )}
    </section>
  );
});

export const LeftSidebar: React.FC<LeftSidebarProps> = React.memo(({
  width,
  tree,
  activeRelPath,
  outline,
  activeOutlineId,
  f8Highlights,
  onOpenFile,
  onCreateFile,
  onCreateDir,
  onRenameEntry,
  onDeleteEntry,
  onRevealInExplorer,
  onCopyFullPath,
  onOpenContextMenu,
  onJumpOutline,
  onCycleF8Term,
  onRemoveF8Term,
  onClearAllF8,
}) => {
  const sidebarRef = useRef<HTMLElement | null>(null);
  const [filesOpen, setFilesOpen] = useState(true);
  // Positions shift on every insertion above a heading. Read the latest
  // committed position on click without rerendering every outline row.
  const navigation = useRef({ outline, onJumpOutline });
  React.useLayoutEffect(() => { navigation.current = { outline, onJumpOutline }; }, [outline, onJumpOutline]);
  const jump = React.useCallback((index: number) => {
    const item = navigation.current.outline[index];
    if (item) navigation.current.onJumpOutline(item.pos);
  }, []);
  const [outlineOpen, setOutlineOpen] = useState(true);
  const [outlineHeight, setOutlineHeight] = useState<number>(readOutlineHeightPref);
  const handleToggleFilesOpen = React.useCallback(() => setFilesOpen((v) => !v), []);

  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  const startVerticalResize = (startY: number) => {
    dragCleanupRef.current?.();
    const startH = outlineHeight;
    const totalH = sidebarRef.current?.clientHeight ?? 680;
    const maxH = Math.max(150, Math.min(460, totalH - 160));
    let latestH = startH;

    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: MouseEvent) => {
      latestH = Math.max(110, Math.min(maxH, Math.round(startH - (ev.clientY - startY))));
      setOutlineHeight(latestH);
    };

    const cleanup = (persist: boolean) => {
      dragCleanupRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (persist) {
        try {
          localStorage.setItem("emde:leftOutlineHeight", String(latestH));
        } catch {
          // ignore
        }
      }
    };

    const onUp = () => cleanup(true);
    dragCleanupRef.current = () => cleanup(false);

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const outlinePaneStyle: React.CSSProperties =
    outlineOpen && filesOpen
      ? { height: `${outlineHeight}px`, flex: "0 0 auto" }
      : outlineOpen
      ? { flex: "1 1 0", minHeight: 0 }
      : { flex: "0 0 auto" };

  return (
    <aside
      ref={sidebarRef}
      className="emde-left-sidebar"
      data-testid="left-sidebar"
      style={{ width: `${width}px` }}
    >
      {/* Top Pane: Memoized Workspace File Tree (isolated from outline/scroll-spy updates) */}
      <FileTreePane
        tree={tree}
        activeRelPath={activeRelPath}
        filesOpen={filesOpen}
        onToggleOpen={handleToggleFilesOpen}
        onOpenFile={onOpenFile}
        onCreateFile={onCreateFile}
        onCreateDir={onCreateDir}
        onRenameEntry={onRenameEntry}
        onDeleteEntry={onDeleteEntry}
        onRevealInExplorer={onRevealInExplorer}
        onCopyFullPath={onCopyFullPath}
        onOpenContextMenu={onOpenContextMenu}
      />

      {/* Draggable Vertical Split Handle between Files and Outline */}
      {filesOpen && outlineOpen && (
        <div
          className="emde-sidebar-v-resizer"
          data-testid="left-split-resizer"
          onMouseDown={(e) => {
            e.preventDefault();
            startVerticalResize(e.clientY);
          }}
        />
      )}

      {/* Bottom Pane: Live Scroll-Spy Outline */}
      <section
        className={`emde-sidebar-pane is-outline ${outlineOpen ? "is-open" : ""}`}
        style={outlinePaneStyle}
        data-testid="left-outline-pane"
      >
        <div
          className={`emde-sidebar-pane-head ${!(filesOpen && outlineOpen) ? "is-bordered" : ""}`}
        >
          <button
            type="button"
            className="emde-sidebar-pane-toggle"
            onClick={() => setOutlineOpen((v) => !v)}
            aria-expanded={outlineOpen}
          >
            <ChevronRight
              size={12.5}
              className={`emde-chevron-h ${outlineOpen ? "is-open" : ""}`}
            />
            <ListTree size={13} className="emde-pane-icon" />
            <span>目录</span>
            {outline.length > 0 && (
              <span className="emde-pane-count">{outline.length}</span>
            )}
          </button>
        </div>

        {outlineOpen && (
          <div
            className="emde-outline-list emde-view-enter"
            data-testid="outline-list"
          >
            {outline.length === 0 ? (
              <div className="emde-empty-minimal">—</div>
            ) : (
              outline.map((item, index) => (
                <OutlineRow key={index} index={index} title={item.text} level={item.level}
                  active={activeOutlineId === item.id} jump={jump} />
              ))
            )}
          </div>
        )}
      </section>

      {/* Conditional F8 Highlight Strip (zero height when inactive!) */}
      {f8Highlights.length > 0 && (
        <section className="emde-sidebar-f8-strip emde-view-enter" data-testid="f8-highlight-strip">
          <div className="emde-sidebar-f8-head">
            <span className="emde-sidebar-f8-title">
              F8 标记 · {f8Highlights.length}
            </span>
            <button
              type="button"
              className="emde-text-btn"
              onClick={onClearAllF8}
              title="清空"
              aria-label="清空 F8 高亮"
            >
              <Trash2 size={12} />
            </button>
          </div>
          <div className="emde-f8-chip-list">
            {f8Highlights.map((item) => (
              <span
                key={item.term}
                className={`emde-f8-chip emde-f8-color-${item.colorIndex % 6}`}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onRemoveF8Term(item.term);
                }}
              >
                <button
                  type="button"
                  className="emde-f8-chip-label"
                  onClick={() => onCycleF8Term(item.term)}
                >
                  {item.term}
                </button>
                <button
                  type="button"
                  onClick={() => onRemoveF8Term(item.term)}
                  aria-label={`移除 ${item.term}`}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        </section>
      )}
    </aside>
  );
});
