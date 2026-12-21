import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Code2, Command, FileText, Hash, Terminal } from "lucide-react";
import type { OutlineItem, SymbolSummary, TreeNode } from "@/types/emde";
import { registerBlockingOverlay } from "@/utils/overlayBus";

export interface PaletteCommand {
  id: string;
  label: string;
  category: "command" | "heading" | "file" | "symbol";
  group?: string;
  keywords?: string;
  shortcut?: string;
  detail?: string;
  run: () => void;
}

interface IndexedPaletteItem extends PaletteCommand {
  labelLower: string;
  searchText: string;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: PaletteCommand[];
  outline: OutlineItem[];
  tree: TreeNode[];
  symbols?: SymbolSummary[];
  onJumpOutline: (pos: number) => void;
  onOpenFile: (relPath: string) => void;
  onSelectSymbol?: (sym: SymbolSummary) => void;
}

function flattenFiles(nodes: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  for (const n of nodes) {
    if (n.isDir) out.push(...flattenFiles(n.children));
    else out.push(n);
  }
  return out;
}

export const CommandPalette: React.FC<CommandPaletteProps> = React.memo(
  ({
    open,
    onClose,
    commands,
    outline,
    tree,
    symbols = [],
    onJumpOutline,
    onOpenFile,
    onSelectSymbol,
  }) => {
    const [query, setQuery] = useState("");
    const activeIdx = useRef(0);
    const activeRow = useRef<HTMLElement | null>(null);
    const pointerMode = useRef(false);
    const inputRef = useRef<HTMLInputElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);

    useLayoutEffect(() => {
      if (!open) return;
      setQuery("");
      activeIdx.current = 0;
      pointerMode.current = false;
      inputRef.current?.focus();
    }, [open]);

    useEffect(() => {
      if (!open) return;
      return registerBlockingOverlay("command-palette", { onEscape: onClose });
    }, [open, onClose]);

    const indexedCommands = useMemo(
      () => commands.map((c) => ({
        ...c,
        labelLower: c.label.toLowerCase(),
        searchText: `${c.label} ${c.detail || ""} ${c.keywords || ""} ${c.shortcut || ""} ${c.group || ""}`.toLowerCase(),
      })),
      [commands]
    );

    // The empty palette only shows commands. Build the much larger workspace
    // index once per search session, after the first non-whitespace character.
    const searching = open && query.trim().length > 0;
    const allItems = useMemo(() => {
      if (!searching) return [];
      const headingItems: IndexedPaletteItem[] = outline.map((h) => ({
        id: `heading-${h.id}`,
        label: h.text,
        category: "heading",
        group: "大纲",
        detail: `H${h.level}`,
        labelLower: h.text.toLowerCase(),
        searchText: `${h.text} h${h.level}`.toLowerCase(),
        run: () => onJumpOutline(h.pos),
      }));

      const fileItems: IndexedPaletteItem[] = flattenFiles(tree).map((f) => ({
        id: `file-${f.relPath}`,
        label: f.name,
        category: "file",
        group: "文件",
        detail: f.relPath,
        labelLower: f.name.toLowerCase(),
        searchText: `${f.name} ${f.relPath}`.toLowerCase(),
        run: () => onOpenFile(f.relPath),
      }));

      const symbolItems: IndexedPaletteItem[] = onSelectSymbol
        ? symbols.map((s) => {
            const detail = `${s.kind} · ${s.relPath}:${s.line}`;
            return {
              id: `sym-${s.relPath}-${s.name}-${s.line}`,
              label: s.name,
              category: "symbol",
              group: "C 符号",
              detail,
              labelLower: s.name.toLowerCase(),
              searchText: `${s.name} ${detail}`.toLowerCase(),
              run: () => onSelectSymbol(s),
            };
          })
        : [];

      return [...indexedCommands, ...headingItems, ...fileItems, ...symbolItems];
    }, [searching, indexedCommands, outline, tree, symbols, onJumpOutline, onOpenFile, onSelectSymbol]);

    const filtered = useMemo(() => {
      if (!open) return [];
      const q = query.trim().toLowerCase();
      // Empty query: display the full organized command catalog (scrollable, never truncated at 24)
      if (!q) return indexedCommands;

      const tokens = q.split(/\s+/).filter(Boolean);
      const exactStarts: IndexedPaletteItem[] = [];
      const labelMatches: IndexedPaletteItem[] = [];
      const otherMatches: IndexedPaletteItem[] = [];

      for (let i = 0; i < allItems.length; i++) {
        const item = allItems[i];
        let matched = true;
        for (let t = 0; t < tokens.length; t++) {
          if (!item.searchText.includes(tokens[t])) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
        if (item.labelLower.startsWith(q)) {
          exactStarts.push(item);
        } else if (item.labelLower.includes(q)) {
          labelMatches.push(item);
        } else {
          otherMatches.push(item);
        }
        if (exactStarts.length + labelMatches.length + otherMatches.length >= 60) break;
      }

      return [...exactStarts, ...labelMatches, ...otherMatches].slice(0, 40);
    }, [open, indexedCommands, allItems, query]);

    // Keep high-frequency navigation local to two rows. Mouse entry events
    // also fire under a stationary pointer when keyboard navigation scrolls.
    const activate = (row: HTMLElement | null) => {
      if (row === activeRow.current) return;
      activeRow.current?.classList.remove("active");
      row?.classList.add("active");
      activeRow.current = row;
      activeIdx.current = Number(row?.dataset.index ?? 0);
    };
    const rowAt = (index: number) =>
      listRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`) ?? null;

    useLayoutEffect(() => {
      if (!open) {
        activeRow.current = null;
        return;
      }
      // Whitespace-only edits reset selection even when the array is reused.
      activate(rowAt(Math.min(activeIdx.current, Math.max(0, filtered.length - 1))));
    }, [open, filtered, query]);

    if (!open) return null;

    const showGroupHeaders = query.trim().length === 0;

    const execute = (item: PaletteCommand) => {
      onClose();
      item.run();
    };

    return (
      <div
        className="emde-palette-backdrop"
        data-testid="command-palette"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div className="emde-palette-box">
          <div className="emde-palette-input-row">
            <Command size={14.5} />
            <input
              ref={inputRef}
              type="text"
              placeholder="搜索全部命令、标题、文件或 C 符号…"
              value={query}
              onChange={(e) => {
                pointerMode.current = false;
                setQuery(e.target.value);
                activeIdx.current = 0;
                if (listRef.current) listRef.current.scrollTop = 0;
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  onClose();
                } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  pointerMode.current = false;
                  const step = e.key === "ArrowDown" ? 1 : -1;
                  const next = Math.max(0, Math.min(activeIdx.current + step, filtered.length - 1));
                  const row = rowAt(next);
                  activate(row);
                  row?.scrollIntoView({ block: "nearest", behavior: "instant" });
                } else if (e.key === "Enter" && filtered[activeIdx.current]) {
                  e.preventDefault();
                  execute(filtered[activeIdx.current]);
                }
              }}
            />
            <kbd>Esc</kbd>
          </div>

          <div
            className="emde-palette-list"
            ref={listRef}
            onWheel={() => { pointerMode.current = true; }}
            onPointerOver={(e) => {
              if (!pointerMode.current) return;
              const row = (e.target as Element).closest<HTMLElement>(".emde-palette-item");
              if (row) activate(row);
            }}
            onPointerMove={(e) => {
              pointerMode.current = true;
              const row = (e.target as Element).closest<HTMLElement>(".emde-palette-item");
              if (row) activate(row);
            }}
          >
            {filtered.length === 0 ? (
              <div className="emde-empty-minimal">无匹配项</div>
            ) : (
              filtered.map((item, idx) => {
                const prevGroup = idx > 0 ? filtered[idx - 1].group : undefined;
                const renderGroupHeader =
                  showGroupHeaders && item.group && item.group !== prevGroup;
                return (
                  <React.Fragment key={item.id}>
                    {renderGroupHeader && (
                      <div className="emde-palette-group">{item.group}</div>
                    )}
                    <button
                      type="button"
                      className="emde-palette-item"
                      data-index={idx}
                      onClick={() => execute(item)}
                    >
                      <span className="emde-palette-icon">
                        {item.category === "command" ? (
                          <Terminal size={13.5} />
                        ) : item.category === "heading" ? (
                          <Hash size={13.5} />
                        ) : item.category === "symbol" ? (
                          <Code2 size={13.5} />
                        ) : (
                          <FileText size={13.5} />
                        )}
                      </span>
                      <span className="emde-palette-label">{item.label}</span>
                      {item.detail && <span className="emde-palette-detail">{item.detail}</span>}
                      {item.shortcut && <kbd className="emde-palette-kbd">{item.shortcut}</kbd>}
                    </button>
                  </React.Fragment>
                );
              })
            )}
          </div>
        </div>
      </div>
    );
  }
);
