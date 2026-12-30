import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Code2,
  Command,
  Cpu,
  FileText,
  Hash,
  Search,
  Terminal,
  Waypoints,
} from "lucide-react";
import { bridge } from "@/services/bridge";
import type {
  EdaSearchHit,
  OutlineItem,
  SvdRegisterSearchHit,
  SymbolSummary,
  TreeNode,
} from "@/types/emde";
import { registerBlockingOverlay } from "@/utils/overlayBus";

export interface PaletteCommand {
  id: string;
  label: string;
  category: "command" | "heading" | "file" | "symbol" | "svd" | "eda";
  group?: string;
  keywords?: string;
  shortcut?: string;
  detail?: string;
  run: () => void;
}

type PreviewPayload =
  | { kind: "svd"; hit: SvdRegisterSearchHit }
  | { kind: "eda"; hit: EdaSearchHit }
  | { kind: "symbol"; sym: SymbolSummary }
  | { kind: "file"; relPath: string; name: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "command"; group?: string; shortcut?: string; detail?: string };

interface IndexedPaletteItem extends PaletteCommand {
  labelLower: string;
  searchText: string;
  preview: PreviewPayload;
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
  onSelectSvdRegister?: (regQuery: string) => void;
  onSelectEdaHit?: (hit: EdaSearchHit) => void;
}

type ScopeId = "all" | "file" | "heading" | "symbol" | "svd" | "eda" | "command";

interface ScopeSpec {
  id: ScopeId;
  label: string;
  prefix?: string;
}

function parseQueryPrefix(raw: string): { prefixScope: ScopeId | null; term: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith(">")) return { prefixScope: "command", term: trimmed.slice(1).trim() };
  if (trimmed.startsWith("#")) return { prefixScope: "heading", term: trimmed.slice(1).trim() };
  if (trimmed.startsWith("@")) return { prefixScope: "symbol", term: trimmed.slice(1).trim() };
  if (trimmed.startsWith("%")) return { prefixScope: "svd", term: trimmed.slice(1).trim() };
  if (trimmed.startsWith("$")) return { prefixScope: "eda", term: trimmed.slice(1).trim() };
  return { prefixScope: null, term: trimmed };
}

function stripLeadingPrefix(raw: string): string {
  const trimmed = raw.trimStart();
  if (/^[>#@%$]/.test(trimmed)) {
    return trimmed.slice(1).trimStart();
  }
  return raw;
}

function flattenFiles(nodes: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  for (const n of nodes) {
    if (n.isDir) out.push(...flattenFiles(n.children));
    else out.push(n);
  }
  return out;
}

function fileExtBadge(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "FILE";
  return name.slice(dot + 1).toUpperCase().slice(0, 6);
}

function highlightMatches(text: string, tokens: string[]): React.ReactNode {
  if (tokens.length === 0 || !text) return text;
  const lower = text.toLowerCase();
  const spans: Array<[number, number]> = [];
  for (const tok of tokens) {
    if (!tok) continue;
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(tok, from);
      if (idx < 0) break;
      spans.push([idx, idx + tok.length]);
      from = idx + tok.length;
    }
  }
  if (spans.length === 0) return text;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1];
    if (!last || s > last[1]) merged.push([s, e]);
    else if (e > last[1]) last[1] = e;
  }
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  merged.forEach(([s, e], i) => {
    if (s > cursor) nodes.push(text.slice(cursor, s));
    nodes.push(
      <mark key={`hl-${i}`} className="emde-palette-hl">
        {text.slice(s, e)}
      </mark>
    );
    cursor = e;
  });
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

const DOMAIN_ORDER: readonly PaletteCommand["category"][] = [
  "svd",
  "eda",
  "symbol",
  "heading",
  "file",
  "command",
];

const DOMAIN_LABELS: Record<PaletteCommand["category"], string> = {
  svd: "SVD 寄存器",
  eda: "原理图器件与网络",
  symbol: "C 符号",
  heading: "大纲",
  file: "文件",
  command: "命令",
};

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
    onSelectSvdRegister,
    onSelectEdaHit,
  }) => {
    const [query, setQuery] = useState("");
    const [manualScope, setManualScope] = useState<ScopeId>("all");
    const [activeIndex, setActiveIndex] = useState(0);
    const [svdHits, setSvdHits] = useState<SvdRegisterSearchHit[]>([]);
    const [edaHits, setEdaHits] = useState<EdaSearchHit[]>([]);
    const [asyncLoading, setAsyncLoading] = useState(false);

    const pointerMode = useRef(false);
    const keyboardNavPending = useRef(false);
    const inputRef = useRef<HTMLInputElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);

    const visibleScopes = useMemo<ScopeSpec[]>(() => {
      const list: ScopeSpec[] = [
        { id: "all", label: "全部" },
        { id: "file", label: "文件" },
        { id: "heading", label: "大纲", prefix: "#" },
      ];
      if (onSelectSymbol) list.push({ id: "symbol", label: "符号", prefix: "@" });
      if (onSelectSvdRegister) list.push({ id: "svd", label: "寄存器", prefix: "%" });
      if (onSelectEdaHit) list.push({ id: "eda", label: "原理图", prefix: "$" });
      list.push({ id: "command", label: "命令", prefix: ">" });
      return list;
    }, [onSelectSymbol, onSelectSvdRegister, onSelectEdaHit]);

    useLayoutEffect(() => {
      if (!open) return;
      setQuery("");
      setManualScope("all");
      setActiveIndex(0);
      setSvdHits([]);
      setEdaHits([]);
      setAsyncLoading(false);
      pointerMode.current = false;
      keyboardNavPending.current = false;
      inputRef.current?.focus();
    }, [open]);

    useEffect(() => {
      if (!open) return;
      return registerBlockingOverlay("command-palette", { onEscape: onClose });
    }, [open, onClose]);

    const { prefixScope, term } = useMemo(() => parseQueryPrefix(query), [query]);
    const effectiveScope: ScopeId = prefixScope ?? manualScope;

    // Debounced async cross-dimensional hardware search (SVD registers + EDA components/nets)
    useEffect(() => {
      if (!open) return;
      const shouldQuerySvd =
        Boolean(onSelectSvdRegister) &&
        (effectiveScope === "svd" || (effectiveScope === "all" && term.length >= 2));
      const shouldQueryEda =
        Boolean(onSelectEdaHit) &&
        (effectiveScope === "eda" || (effectiveScope === "all" && term.length >= 2));

      if (!shouldQuerySvd && !shouldQueryEda) {
        setSvdHits([]);
        setEdaHits([]);
        setAsyncLoading(false);
        return;
      }

      let cancelled = false;
      const svdLimit = effectiveScope === "svd" ? 30 : 12;
      const edaLimit = effectiveScope === "eda" ? 30 : 12;
      const svdKey = `${svdLimit}:${term.toLowerCase()}`;
      const edaKey = `${edaLimit}:${term.toLowerCase()}`;
      const cachedSvd = shouldQuerySvd ? hwSearchCacheRef.current.svd.get(svdKey) : [];
      const cachedEda = shouldQueryEda ? hwSearchCacheRef.current.eda.get(edaKey) : [];
      if (cachedSvd !== undefined && cachedEda !== undefined) {
        setSvdHits(cachedSvd);
        setEdaHits(cachedEda);
        setAsyncLoading(false);
        return;
      }

      setAsyncLoading(true);
      const timer = window.setTimeout(() => {
        const tasks: Promise<void>[] = [];
        if (shouldQuerySvd) {
          if (cachedSvd !== undefined) {
            setSvdHits(cachedSvd);
          } else {
            tasks.push(
              bridge
                .searchSvdRegisters(term, svdLimit)
                .then((rows) => {
                  hwSearchCacheRef.current.svd.set(svdKey, rows);
                  if (!cancelled) setSvdHits(rows);
                })
                .catch(() => {
                  if (!cancelled) setSvdHits([]);
                })
            );
          }
        } else {
          setSvdHits([]);
        }
        if (shouldQueryEda) {
          if (cachedEda !== undefined) {
            setEdaHits(cachedEda);
          } else {
            tasks.push(
              bridge
                .searchEdaSymbols(term, edaLimit)
                .then((rows) => {
                  hwSearchCacheRef.current.eda.set(edaKey, rows);
                  if (!cancelled) setEdaHits(rows);
                })
                .catch(() => {
                  if (!cancelled) setEdaHits([]);
                })
            );
          }
        } else {
          setEdaHits([]);
        }
        void Promise.all(tasks).finally(() => {
          if (!cancelled) setAsyncLoading(false);
        });
      }, 75);

      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [open, effectiveScope, term, onSelectSvdRegister, onSelectEdaHit]);

    const indexedCommands = useMemo<IndexedPaletteItem[]>(
      () =>
        commands.map((c) => ({
          ...c,
          labelLower: c.label.toLowerCase(),
          searchText: `${c.label} ${c.detail || ""} ${c.keywords || ""} ${c.shortcut || ""} ${c.group || ""}`.toLowerCase(),
          preview: {
            kind: "command",
            group: c.group,
            shortcut: c.shortcut,
            detail: c.detail,
          },
        })),
      [commands]
    );

    const flatFiles = useMemo(() => flattenFiles(tree), [tree]);

    const hwSearchCacheRef = useRef<{
      svd: Map<string, SvdRegisterSearchHit[]>;
      eda: Map<string, EdaSearchHit[]>;
    }>({ svd: new Map(), eda: new Map() });

    useEffect(() => {
      if (open) {
        hwSearchCacheRef.current.svd.clear();
        hwSearchCacheRef.current.eda.clear();
      }
    }, [open]);

    const isDefaultCommandsView = effectiveScope === "all" && query.trim().length === 0;

    // Separate static local index from async hardware hits so SVD/EDA responses never trigger
    // 2× full lowercasing & allocation of all workspace symbols, outline headings, and files.
    const staticLocalItems = useMemo<IndexedPaletteItem[]>(() => {
      if (!open || isDefaultCommandsView) return [];
      const items: IndexedPaletteItem[] = [];

      if (effectiveScope === "all" || effectiveScope === "symbol") {
        if (onSelectSymbol) {
          for (const s of symbols) {
            const detail = `${s.relPath}:${s.line}`;
            items.push({
              id: `sym-${s.relPath}-${s.name}-${s.line}`,
              label: s.name,
              category: "symbol",
              group: DOMAIN_LABELS.symbol,
              detail,
              labelLower: s.name.toLowerCase(),
              searchText: `${s.name} ${s.kind} ${detail} ${s.signature}`.toLowerCase(),
              preview: { kind: "symbol", sym: s },
              run: () => onSelectSymbol(s),
            });
          }
        }
      }

      if (effectiveScope === "all" || effectiveScope === "heading") {
        for (const h of outline) {
          items.push({
            id: `heading-${h.id}`,
            label: h.text,
            category: "heading",
            group: DOMAIN_LABELS.heading,
            detail: `H${h.level}`,
            labelLower: h.text.toLowerCase(),
            searchText: `${h.text} h${h.level}`.toLowerCase(),
            preview: { kind: "heading", level: h.level, text: h.text },
            run: () => onJumpOutline(h.pos),
          });
        }
      }

      if (effectiveScope === "all" || effectiveScope === "file") {
        for (const f of flatFiles) {
          items.push({
            id: `file-${f.relPath}`,
            label: f.name,
            category: "file",
            group: DOMAIN_LABELS.file,
            detail: f.relPath,
            labelLower: f.name.toLowerCase(),
            searchText: `${f.name} ${f.relPath}`.toLowerCase(),
            preview: { kind: "file", relPath: f.relPath, name: f.name },
            run: () => onOpenFile(f.relPath),
          });
        }
      }

      if (effectiveScope === "all" || effectiveScope === "command") {
        items.push(...indexedCommands);
      }

      return items;
    }, [
      open,
      isDefaultCommandsView,
      effectiveScope,
      symbols,
      outline,
      flatFiles,
      indexedCommands,
      onJumpOutline,
      onOpenFile,
      onSelectSymbol,
    ]);

    const hwItems = useMemo<IndexedPaletteItem[]>(() => {
      if (!open || isDefaultCommandsView) return [];
      const items: IndexedPaletteItem[] = [];

      if ((effectiveScope === "all" || effectiveScope === "svd") && onSelectSvdRegister) {
        for (const r of svdHits) {
          const desc = r.description ? ` · ${r.description}` : "";
          const detail = `${r.addressHex} · ${r.chipName}${desc}`;
          items.push({
            id: `svd-${r.chipId}-${r.peripheral}-${r.registerName}`,
            label: r.query,
            category: "svd",
            group: DOMAIN_LABELS.svd,
            detail,
            labelLower: r.query.toLowerCase(),
            searchText: `${r.query} ${r.peripheral} ${r.registerName} ${detail}`.toLowerCase(),
            preview: { kind: "svd", hit: r },
            run: () => onSelectSvdRegister(r.query),
          });
        }
      }

      if ((effectiveScope === "all" || effectiveScope === "eda") && onSelectEdaHit) {
        for (const h of edaHits) {
          items.push({
            id: `eda-${h.kind}-${h.projectId}-${h.name}`,
            label: h.name,
            category: "eda",
            group: DOMAIN_LABELS.eda,
            detail: h.detail,
            labelLower: h.name.toLowerCase(),
            searchText: `${h.name} ${h.detail} ${h.kind}`.toLowerCase(),
            preview: { kind: "eda", hit: h },
            run: () => onSelectEdaHit(h),
          });
        }
      }

      return items;
    }, [open, isDefaultCommandsView, effectiveScope, svdHits, edaHits, onSelectSvdRegister, onSelectEdaHit]);

    const allItems = useMemo<IndexedPaletteItem[]>(
      () => (hwItems.length === 0 ? staticLocalItems : [...hwItems, ...staticLocalItems]),
      [hwItems, staticLocalItems]
    );

    const queryTokens = useMemo(
      () => term.toLowerCase().split(/\s+/).filter(Boolean),
      [term]
    );

    const filtered = useMemo<IndexedPaletteItem[]>(() => {
      if (!open) return [];
      if (isDefaultCommandsView) return indexedCommands;

      const q = term.toLowerCase();
      const scoreRank = (item: IndexedPaletteItem): number => {
        if (!q) return 0;
        if (item.labelLower === q) return 0;
        if (item.labelLower.startsWith(q)) return 1;
        if (item.labelLower.includes(q)) return 2;
        return 3;
      };

      const matched: IndexedPaletteItem[] = [];
      for (let i = 0; i < allItems.length; i++) {
        const item = allItems[i];
        const serverFiltered = item.category === "svd" || item.category === "eda";
        if (q && !serverFiltered) {
          let ok = true;
          for (let t = 0; t < queryTokens.length; t++) {
            if (!item.searchText.includes(queryTokens[t])) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
        }
        matched.push(item);
      }

      // Single-scope mode: sort purely by relevance rank
      if (effectiveScope !== "all") {
        matched.sort((a, b) => scoreRank(a) - scoreRank(b));
        return matched.slice(0, 40);
      }

      // Cross-dimensional "all" mode: group cleanly by domain and cap per category
      // so one huge category never buries matching files, commands, or symbols.
      const buckets = new Map<PaletteCommand["category"], IndexedPaletteItem[]>();
      for (const item of matched) {
        const list = buckets.get(item.category);
        if (list) list.push(item);
        else buckets.set(item.category, [item]);
      }

      const grouped: IndexedPaletteItem[] = [];
      const perBucketCap = 8;
      for (const cat of DOMAIN_ORDER) {
        const bucket = buckets.get(cat);
        if (!bucket || bucket.length === 0) continue;
        bucket.sort((a, b) => scoreRank(a) - scoreRank(b));
        grouped.push(...bucket.slice(0, perBucketCap));
        if (grouped.length >= 42) break;
      }
      return grouped.slice(0, 42);
    }, [open, isDefaultCommandsView, indexedCommands, allItems, term, queryTokens, effectiveScope]);

    const safeActiveIndex =
      filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1);
    const activeItem = filtered[safeActiveIndex] ?? null;

    // Reset active index and scroll top when query or scope changes
    useLayoutEffect(() => {
      if (!open) return;
      setActiveIndex(0);
      if (listRef.current) listRef.current.scrollTop = 0;
    }, [open, query, manualScope]);

    // Scroll keyboard-activated row into view smoothly
    useLayoutEffect(() => {
      if (!open || !keyboardNavPending.current) return;
      keyboardNavPending.current = false;
      const row = listRef.current?.querySelector<HTMLElement>(
        `[data-index="${safeActiveIndex}"]`
      );
      row?.scrollIntoView({ block: "nearest", behavior: "instant" });
    }, [open, safeActiveIndex, filtered]);

    const selectScope = useCallback((nextScope: ScopeId) => {
      setManualScope(nextScope);
      setQuery((prev) => stripLeadingPrefix(prev));
      pointerMode.current = false;
      setActiveIndex(0);
      inputRef.current?.focus();
    }, []);

    const cycleScope = useCallback(
      (delta: number) => {
        const idx = visibleScopes.findIndex((s) => s.id === effectiveScope);
        const nextIdx = (idx + delta + visibleScopes.length) % visibleScopes.length;
        selectScope(visibleScopes[nextIdx].id);
      },
      [visibleScopes, effectiveScope, selectScope]
    );

    if (!open) return null;

    const execute = (item: PaletteCommand) => {
      onClose();
      item.run();
    };

    const renderIcon = (cat: PaletteCommand["category"]) => {
      switch (cat) {
        case "command":
          return <Terminal size={13.5} />;
        case "heading":
          return <Hash size={13.5} />;
        case "symbol":
          return <Code2 size={13.5} />;
        case "svd":
          return <Cpu size={13.5} />;
        case "eda":
          return <Waypoints size={13.5} />;
        default:
          return <FileText size={13.5} />;
      }
    };

    const isMonoCategory = (cat: PaletteCommand["category"]) =>
      cat === "svd" || cat === "eda" || cat === "symbol";

    const renderPreviewPane = (item: IndexedPaletteItem | null) => {
      if (!item) {
        return (
          <div className="emde-palette-preview-empty">
            <Search size={18} />
            <span>{asyncLoading ? "正在检索硬件索引…" : "输入关键词跨维度检索"}</span>
          </div>
        );
      }

      const p = item.preview;
      if (p.kind === "svd") {
        const h = p.hit;
        return (
          <div className="emde-palette-preview-card" data-testid="palette-preview-pane">
            <div className="emde-palette-prev-head">
              <span className="emde-palette-prev-title is-mono">{h.query}</span>
              <span className="emde-palette-cat-pill is-svd">SVD</span>
            </div>
            <div className="emde-palette-prev-kv">
              <div className="emde-palette-kv-row">
                <span className="emde-palette-kv-k">地址</span>
                <span className="emde-palette-kv-v is-mono">{h.addressHex}</span>
              </div>
              <div className="emde-palette-kv-row">
                <span className="emde-palette-kv-k">芯片</span>
                <span className="emde-palette-kv-v">{h.chipName}</span>
              </div>
              <div className="emde-palette-kv-row">
                <span className="emde-palette-kv-k">外设</span>
                <span className="emde-palette-kv-v is-mono">{h.peripheral}</span>
              </div>
            </div>
            {h.description && <div className="emde-palette-prev-desc">{h.description}</div>}
            <div className="emde-palette-prev-action">↵ 在右侧寄存器面板打开位域详情</div>
          </div>
        );
      }

      if (p.kind === "eda") {
        const h = p.hit;
        const isNet = h.kind === "net";
        return (
          <div className="emde-palette-preview-card" data-testid="palette-preview-pane">
            <div className="emde-palette-prev-head">
              <span className="emde-palette-prev-title is-mono">{h.name}</span>
              <span className={`emde-palette-cat-pill ${isNet ? "is-eda" : "is-svd"}`}>
                {isNet ? "网络" : "器件"}
              </span>
            </div>
            <div className="emde-palette-prev-kv">
              <div className="emde-palette-kv-row">
                <span className="emde-palette-kv-k">工程</span>
                <span className="emde-palette-kv-v is-mono" title={h.projectRelPath}>
                  {h.projectRelPath.split("/").pop() || h.projectRelPath}
                </span>
              </div>
              {h.sheetTitle && (
                <div className="emde-palette-kv-row">
                  <span className="emde-palette-kv-k">图纸</span>
                  <span className="emde-palette-kv-v is-mono">{h.sheetTitle}</span>
                </div>
              )}
            </div>
            {h.detail && <div className="emde-palette-prev-desc">{h.detail}</div>}
            <div className="emde-palette-prev-action">
              {isNet ? "↵ 在右侧网表工作台查看全部端点" : "↵ 在右侧网表工作台查看引脚与连接"}
            </div>
          </div>
        );
      }

      if (p.kind === "symbol") {
        const s = p.sym;
        return (
          <div className="emde-palette-preview-card" data-testid="palette-preview-pane">
            <div className="emde-palette-prev-head">
              <span className="emde-palette-prev-title is-mono">{s.name}</span>
              <span className="emde-palette-cat-pill is-sym">{s.kind}</span>
            </div>
            <div className="emde-palette-prev-kv">
              <div className="emde-palette-kv-row">
                <span className="emde-palette-kv-k">文件</span>
                <span className="emde-palette-kv-v is-mono" title={s.relPath}>
                  {s.relPath}
                </span>
              </div>
              <div className="emde-palette-kv-row">
                <span className="emde-palette-kv-k">位置</span>
                <span className="emde-palette-kv-v is-mono">第 {s.line} 行</span>
              </div>
            </div>
            {s.signature && <pre className="emde-palette-prev-code">{s.signature}</pre>}
            <div className="emde-palette-prev-action">↵ 在右侧源码上下文查看定义</div>
          </div>
        );
      }

      if (p.kind === "file") {
        const lower = p.relPath.toLowerCase();
        const isPdf = lower.endsWith(".pdf");
        const isEda = lower.endsWith(".epro2") || lower.endsWith(".epro") || lower.endsWith(".enet");
        return (
          <div className="emde-palette-preview-card" data-testid="palette-preview-pane">
            <div className="emde-palette-prev-head">
              <span className="emde-palette-prev-title">{p.name}</span>
              <span className="emde-palette-cat-pill is-file">{fileExtBadge(p.name)}</span>
            </div>
            <div className="emde-palette-prev-kv">
              <div className="emde-palette-kv-row">
                <span className="emde-palette-kv-k">路径</span>
                <span className="emde-palette-kv-v is-mono" title={p.relPath}>
                  {p.relPath}
                </span>
              </div>
            </div>
            <div className="emde-palette-prev-action">
              {isPdf
                ? "↵ 在右侧手册工作台打开 PDF"
                : isEda
                  ? "↵ 在右侧网表工作台打开工程"
                  : "↵ 在编辑器标签页打开"}
            </div>
          </div>
        );
      }

      if (p.kind === "heading") {
        return (
          <div className="emde-palette-preview-card" data-testid="palette-preview-pane">
            <div className="emde-palette-prev-head">
              <span className="emde-palette-prev-title">{p.text}</span>
              <span className="emde-palette-cat-pill is-file">H{p.level}</span>
            </div>
            <div className="emde-palette-prev-desc">当前文档目录章节</div>
            <div className="emde-palette-prev-action">↵ 跳转并定位到该标题</div>
          </div>
        );
      }

      return (
        <div className="emde-palette-preview-card" data-testid="palette-preview-pane">
          <div className="emde-palette-prev-head">
            <span className="emde-palette-prev-title">{item.label}</span>
            {p.shortcut && <kbd className="emde-palette-kbd">{p.shortcut}</kbd>}
          </div>
          {(p.group || p.detail) && (
            <div className="emde-palette-prev-kv">
              {p.group && (
                <div className="emde-palette-kv-row">
                  <span className="emde-palette-kv-k">分类</span>
                  <span className="emde-palette-kv-v">{p.group}</span>
                </div>
              )}
              {p.detail && (
                <div className="emde-palette-kv-row">
                  <span className="emde-palette-kv-k">说明</span>
                  <span className="emde-palette-kv-v is-mono" title={p.detail}>
                    {p.detail}
                  </span>
                </div>
              )}
            </div>
          )}
          <div className="emde-palette-prev-action">↵ 执行此命令</div>
        </div>
      );
    };

    const showGroupHeaders = isDefaultCommandsView || effectiveScope === "all";

    return (
      <div
        className="emde-palette-backdrop"
        data-testid="command-palette"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div className="emde-palette-box is-dual">
          <div className="emde-palette-input-row">
            <Command size={14.5} />
            <input
              ref={inputRef}
              type="text"
              placeholder="搜索文档、C 符号、SVD 寄存器、原理图或命令…"
              value={query}
              onChange={(e) => {
                pointerMode.current = false;
                setQuery(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  onClose();
                } else if (e.key === "Tab") {
                  e.preventDefault();
                  cycleScope(e.shiftKey ? -1 : 1);
                } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  if (filtered.length === 0) return;
                  pointerMode.current = false;
                  keyboardNavPending.current = true;
                  const step = e.key === "ArrowDown" ? 1 : -1;
                  setActiveIndex((cur) =>
                    Math.max(0, Math.min(cur + step, filtered.length - 1))
                  );
                } else if (e.key === "Enter" && activeItem) {
                  e.preventDefault();
                  execute(activeItem);
                }
              }}
            />
            <kbd>Esc</kbd>
          </div>

          {/* Clickable / Tab-cycleable Scope Pill Bar */}
          <div className="emde-palette-scopes" role="tablist" aria-label="检索范围">
            {visibleScopes.map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={effectiveScope === s.id}
                className={`emde-palette-scope-pill${effectiveScope === s.id ? " is-active" : ""}`}
                data-scope={s.id}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => selectScope(s.id)}
              >
                <span>{s.label}</span>
                {s.prefix && <span className="emde-palette-scope-pfx">{s.prefix}</span>}
              </button>
            ))}
          </div>

          {/* Dual-Pane Body: Left Compact List + Right Instant Preview Card */}
          <div className="emde-palette-dual-body">
            <div
              className="emde-palette-list"
              ref={listRef}
              onWheel={() => {
                pointerMode.current = true;
              }}
              onPointerOver={(e) => {
                if (!pointerMode.current) return;
                const row = (e.target as Element).closest<HTMLElement>(".emde-palette-item");
                if (row) setActiveIndex(Number(row.dataset.index ?? 0));
              }}
              onPointerMove={(e) => {
                pointerMode.current = true;
                const row = (e.target as Element).closest<HTMLElement>(".emde-palette-item");
                if (row) setActiveIndex(Number(row.dataset.index ?? 0));
              }}
            >
              {filtered.length === 0 ? (
                <div className="emde-empty-minimal">
                  {asyncLoading ? "正在检索…" : "无匹配项"}
                </div>
              ) : (
                filtered.map((item, idx) => {
                  const prevGroup = idx > 0 ? filtered[idx - 1].group : undefined;
                  const renderGroupHeader =
                    showGroupHeaders && item.group && item.group !== prevGroup;
                  const isActive = idx === safeActiveIndex;
                  const compactSub =
                    item.category === "command"
                      ? item.detail
                      : item.category === "file"
                        ? undefined
                        : item.category === "heading"
                          ? item.detail
                          : undefined;
                  return (
                    <React.Fragment key={item.id}>
                      {renderGroupHeader && (
                        <div className="emde-palette-group">{item.group}</div>
                      )}
                      <button
                        type="button"
                        className={`emde-palette-item${isActive ? " active" : ""}`}
                        data-index={idx}
                        data-category={item.category}
                        onClick={() => execute(item)}
                      >
                        <span className="emde-palette-icon">{renderIcon(item.category)}</span>
                        <span
                          className={`emde-palette-label${isMonoCategory(item.category) ? " is-mono" : ""}`}
                        >
                          {highlightMatches(item.label, queryTokens)}
                        </span>
                        {compactSub && (
                          <span className="emde-palette-detail">{compactSub}</span>
                        )}
                        {item.shortcut && <kbd className="emde-palette-kbd">{item.shortcut}</kbd>}
                      </button>
                    </React.Fragment>
                  );
                })
              )}
            </div>

            <div className="emde-palette-preview-col">{renderPreviewPane(activeItem)}</div>
          </div>

          <div className="emde-palette-foot">
            <div className="emde-palette-foot-keys">
              <span>
                <kbd>↑↓</kbd> 选择
              </span>
              <span>
                <kbd>↵</kbd> 打开
              </span>
              <span>
                <kbd>Tab</kbd> 切换范围
              </span>
            </div>
            <span>{filtered.length > 0 ? `${filtered.length} 项` : ""}</span>
          </div>
        </div>
      </div>
    );
  }
);
