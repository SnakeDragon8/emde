import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Cpu,
  Crosshair,
  GitCommitHorizontal,
  Layers,
  Maximize2,
  Minimize2,
  Plus,
  Search,
  Table2,
  Waypoints,
  X,
} from "lucide-react";
import { bridge } from "@/services/bridge";
import {
  formatComponentPinTableMarkdown,
  formatEdaEmbedMarkdownSrc,
} from "@/services/edaHelper";
import type {
  EdaComponentHit,
  EdaNetHit,
  EdaProjectOverview,
  EdaSearchHit,
} from "@/types/emde";

export interface EdaInspectorPaneProps {
  designator?: string | null;
  netName?: string | null;
  projectHint?: string | null;
  activeDocPath?: string | null;
  isExpandedWidth?: boolean;
  onToggleExpandWidth?: () => void;
  onHighlightInViewer?: (designators: string[]) => void;
  onTrackSymbol?: (symbolName: string) => void;
  onFindReferences?: (query: { symbol: string; file?: string }) => void;
  onInsertEdaEmbed?: (markdownSrc: string, alt: string) => void;
  onInsertPinTable?: (markdown: string, toastLabel?: string) => void;
}

type NavEntry =
  | { view: "overview"; projectHint?: string | null }
  | { view: "component"; designator: string; projectHint?: string | null }
  | { view: "net"; netName: string; projectHint?: string | null };

export const EdaInspectorPane: React.FC<EdaInspectorPaneProps> = ({
  designator,
  netName,
  projectHint,
  activeDocPath = null,
  isExpandedWidth = false,
  onToggleExpandWidth,
  onHighlightInViewer,
  onTrackSymbol,
  onFindReferences,
  onInsertEdaEmbed,
  onInsertPinTable,
}) => {
  const [viewMode, setViewMode] = useState<"overview" | "component" | "net">(
    designator ? "component" : netName ? "net" : "overview"
  );
  const [overviewTab, setOverviewTab] = useState<"components" | "nets">("components");
  const [overview, setOverview] = useState<EdaProjectOverview | null>(null);
  const [compHit, setCompHit] = useState<EdaComponentHit | null>(null);
  const [netHit, setNetHit] = useState<EdaNetHit | null>(null);
  const [history, setHistory] = useState<NavEntry[]>([]);
  const historyRef = useRef<NavEntry[]>(history);
  historyRef.current = history;
  const navReqSeqRef = useRef(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<EdaSearchHit[]>([]);

  const loadOverview = useCallback(async (hint?: string | null) => {
    const seq = ++navReqSeqRef.current;
    setViewMode("overview");
    setLoading(true);
    setError(null);
    try {
      const data = await bridge.getEdaProjectOverview(hint ?? undefined);
      if (seq !== navReqSeqRef.current) return;
      setOverview(data);
      if (!data) setError("当前工作区未发现 .epro2 / .epro / .enet 工程文件");
    } catch (err) {
      if (seq !== navReqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === navReqSeqRef.current) setLoading(false);
    }
  }, []);

  const loadComponent = useCallback(async (des: string, hint?: string | null) => {
    const seq = ++navReqSeqRef.current;
    setViewMode("component");
    setLoading(true);
    setError(null);
    try {
      const hit = await bridge.lookupEdaComponent(des, hint ?? undefined);
      if (seq !== navReqSeqRef.current) return;
      setCompHit(hit);
      if (!hit) setError(`未在原理图/网表中找到器件 ${des}`);
    } catch (err) {
      if (seq !== navReqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === navReqSeqRef.current) setLoading(false);
    }
  }, []);

  const loadNet = useCallback(async (net: string, hint?: string | null) => {
    const seq = ++navReqSeqRef.current;
    setViewMode("net");
    setLoading(true);
    setError(null);
    try {
      const hit = await bridge.lookupEdaNet(net, hint ?? undefined);
      if (seq !== navReqSeqRef.current) return;
      setNetHit(hit);
      if (!hit) setError(`未在原理图/网表中找到网络 ${net}`);
    } catch (err) {
      if (seq !== navReqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === navReqSeqRef.current) setLoading(false);
    }
  }, []);

  const pushCurrentToHistory = useCallback(() => {
    setHistory((prev) => {
      let cur: NavEntry;
      if (viewMode === "component" && compHit) {
        cur = {
          view: "component",
          designator: compHit.component.designator,
          projectHint: compHit.projectId,
        };
      } else if (viewMode === "net" && netHit) {
        cur = {
          view: "net",
          netName: netHit.net.name,
          projectHint: netHit.projectId,
        };
      } else {
        cur = { view: "overview", projectHint: overview?.id ?? projectHint };
      }
      return [...prev.slice(-15), cur];
    });
  }, [viewMode, compHit, netHit, overview, projectHint]);

  const navigateComponent = useCallback(
    (des: string, hint?: string | null, highlight = false) => {
      pushCurrentToHistory();
      void loadComponent(des, hint);
      if (highlight) onHighlightInViewer?.([des]);
    },
    [pushCurrentToHistory, loadComponent, onHighlightInViewer]
  );

  const navigateNet = useCallback(
    (net: string, hint?: string | null) => {
      pushCurrentToHistory();
      void loadNet(net, hint);
    },
    [pushCurrentToHistory, loadNet]
  );

  const navigateBack = useCallback(() => {
    const prev = historyRef.current;
    if (prev.length === 0) {
      setHistory([]);
      void loadOverview(compHit?.projectId ?? netHit?.projectId ?? projectHint);
      return;
    }
    const next = prev.slice(0, -1);
    const target = prev[prev.length - 1];
    historyRef.current = next;
    setHistory(next);
    if (target.view === "overview") {
      void loadOverview(target.projectHint);
    } else if (target.view === "component") {
      void loadComponent(target.designator, target.projectHint);
    } else {
      void loadNet(target.netName, target.projectHint);
    }
  }, [compHit, netHit, projectHint, loadOverview, loadComponent, loadNet]);

  // Sync incoming selection from editor chips, Ctrl+K, or file tree `.epro2`/`.enet` click
  useEffect(() => {
    setHistory([]);
    if (designator) {
      void loadComponent(designator, projectHint);
    } else if (netName) {
      void loadNet(netName, projectHint);
    } else {
      void loadOverview(projectHint);
    }
  }, [designator, netName, projectHint, loadComponent, loadNet, loadOverview]);

  // Instant search across components & nets
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void bridge
        .searchEdaSymbols(q, 24)
        .then((hits) => {
          if (!cancelled) setSearchHits(hits);
        })
        .catch(() => {});
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchQuery]);

  const handleInsertSchematic = (sheetTitle?: string | null, focus?: string[]) => {
    if (!onInsertEdaEmbed || !overview) return;
    const { markdownSrc, alt } = formatEdaEmbedMarkdownSrc({
      activeDocPath,
      projectRelPath: overview.relPath,
      sheetTitle,
      focus,
    });
    onInsertEdaEmbed(markdownSrc, alt);
  };

  const handleInsertComponentPinTable = () => {
    if (!onInsertPinTable || !compHit) return;
    const md = formatComponentPinTableMarkdown(compHit.component);
    onInsertPinTable(md, `已插入 ${compHit.component.designator} 引脚分配表`);
  };

  const activeProjectName =
    viewMode === "component"
      ? compHit?.projectName
      : viewMode === "net"
        ? netHit?.projectName
        : overview?.name;

  const canInsertSchematic =
    Boolean(onInsertEdaEmbed) &&
    Boolean(overview) &&
    overview!.format !== "enet";

  return (
    <div className="emde-eda-inspector" data-testid="eda-inspector-pane">
      {/* Row 1: Sticky Workbench Header (Project Switcher / Back Breadcrumb + Actions) */}
      <div className="emde-eda-wb-head">
        {viewMode === "overview" ? (
          overview && overview.projects.length > 1 ? (
            <select
              className="emde-eda-proj-select"
              aria-label="切换硬件工程"
              value={overview.id}
              onChange={(e) => void loadOverview(e.target.value)}
            >
              {overview.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.format})
                </option>
              ))}
            </select>
          ) : (
            <span className="emde-eda-wb-title" title={overview?.relPath ?? projectHint ?? ""}>
              {overview?.name || "原理图网表"}
            </span>
          )
        ) : (
          <button
            type="button"
            className="emde-eda-back-btn"
            data-testid="eda-back-btn"
            onClick={navigateBack}
            title={history.length > 0 ? "返回上一项" : "返回工程总览"}
          >
            <ArrowLeft size={13} />
            <span className="emde-eda-back-label">
              {history.length > 0 ? "返回" : activeProjectName || "工程总览"}
            </span>
          </button>
        )}

        <div className="emde-eda-wb-actions">
          {viewMode === "overview" && canInsertSchematic && (
            <button
              type="button"
              className="emde-eda-act-btn is-primary"
              data-testid="eda-insert-schematic-btn"
              onClick={() =>
                handleInsertSchematic(
                  overview?.sheets[0]?.title ?? null,
                  overview?.components.slice(0, 3).map((c) => c.designator)
                )
              }
              title="将当前原理图交互卡片插入到 Markdown 文档光标处"
            >
              <Plus size={12} />
              <span>插入原理图</span>
            </button>
          )}
          {onToggleExpandWidth && (
            <button
              type="button"
              className="emde-pdf-insp-btn"
              onClick={onToggleExpandWidth}
              title={isExpandedWidth ? "恢复标准侧栏宽度" : "加宽侧栏查看引脚表"}
            >
              {isExpandedWidth ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          )}
        </div>
      </div>

      {/* Row 2: Sticky Global Search Box */}
      <div className="emde-eda-wb-search-wrap">
        <div className="emde-eda-insp-search">
          <Search size={13} />
          <input
            type="text"
            value={searchQuery}
            placeholder="搜索位号、器件型号或网络名…"
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="emde-eda-clear-btn"
              onClick={() => {
                setSearchQuery("");
                setSearchHits([]);
              }}
              aria-label="清空搜索"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Workbench Body */}
      <div className="emde-eda-wb-body">
        {searchQuery.trim() && (
          <div className="emde-eda-search-section">
            {searchHits.length > 0 ? (
              <div className="emde-eda-search-list">
                {searchHits.map((hit) => (
                  <button
                    key={`${hit.kind}-${hit.projectId}-${hit.name}`}
                    type="button"
                    className="emde-eda-search-row"
                    onClick={() => {
                      setSearchQuery("");
                      setSearchHits([]);
                      if (hit.kind === "component") {
                        navigateComponent(hit.name, hit.projectId, true);
                      } else {
                        navigateNet(hit.name, hit.projectId);
                      }
                    }}
                  >
                    <span className={`emde-eda-kind-tag is-${hit.kind}`}>
                      {hit.kind === "component" ? "器件" : "网络"}
                    </span>
                    <span className="emde-eda-search-name">{hit.name}</span>
                    <span className="emde-eda-search-detail">{hit.detail}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="emde-eda-status">未匹配到器件或网络</div>
            )}
          </div>
        )}

        {loading && <div className="emde-eda-status">正在加载原理图网表…</div>}
        {error && <div className="emde-eda-status is-error">{error}</div>}

        {/* VIEW 1: Project Overview (Sheets + Components/Nets Tabs) */}
        {!loading && viewMode === "overview" && overview && (
          <div className="emde-eda-overview" data-testid="eda-project-overview">
            {overview.sheets.length > 0 && (
              <div className="emde-eda-sheets-wrap">
                <div className="emde-eda-section-title">
                  <Layers size={12} />
                  <span>图纸 ({overview.sheets.length})</span>
                </div>
                <div className="emde-eda-sheet-chips">
                  {overview.sheets.map((s) => (
                    <div key={s.id} className="emde-eda-sheet-pill">
                      <span className="emde-eda-sheet-name">{s.title}</span>
                      {canInsertSchematic && (
                        <button
                          type="button"
                          className="emde-eda-sheet-ins"
                          onClick={() => handleInsertSchematic(s.title)}
                          title={`将图纸 ${s.title} 插入当前文档`}
                        >
                          插入
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="emde-eda-seg-bar" role="tablist" aria-label="网表视图切换">
              <button
                type="button"
                role="tab"
                aria-selected={overviewTab === "components"}
                className={`emde-eda-seg-btn${overviewTab === "components" ? " is-active" : ""}`}
                onClick={() => setOverviewTab("components")}
              >
                器件 ({overview.components.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={overviewTab === "nets"}
                className={`emde-eda-seg-btn${overviewTab === "nets" ? " is-active" : ""}`}
                onClick={() => setOverviewTab("nets")}
              >
                网络 ({overview.nets.length})
              </button>
            </div>

            {overviewTab === "components" ? (
              <div className="emde-eda-list">
                {overview.components.map((c) => {
                  const sub = c.manufacturerPart || c.value || c.deviceName;
                  return (
                    <button
                      key={c.designator}
                      type="button"
                      className="emde-eda-list-row"
                      onClick={() => navigateComponent(c.designator, overview.id, true)}
                    >
                      <span className="emde-eda-list-key is-comp">{c.designator}</span>
                      <span className="emde-eda-list-sub" title={sub}>
                        {sub}
                      </span>
                      <span className="emde-eda-list-meta">
                        {c.pinCount > 0 ? `${c.pinCount}P` : c.footprint}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="emde-eda-list">
                {overview.nets.map((n) => (
                  <button
                    key={n.name}
                    type="button"
                    className="emde-eda-list-row"
                    onClick={() => navigateNet(n.name, overview.id)}
                  >
                    <span className="emde-eda-list-key is-net">{n.name}</span>
                    <span
                      className="emde-eda-list-sub"
                      title={n.previewEndpoints.join(", ")}
                    >
                      {n.previewEndpoints.join(", ")}
                    </span>
                    <span className="emde-eda-list-meta">{n.endpointCount} 点</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* VIEW 2: Component Detail */}
        {!loading && viewMode === "component" && compHit && (
          <div className="emde-eda-card">
            <div className="emde-eda-card-head">
              <div className="emde-eda-card-title">
                <Cpu size={14} className="emde-eda-head-ico" />
                <span className="emde-eda-des">{compHit.component.designator}</span>
                {compHit.component.value && (
                  <span className="emde-eda-val">{compHit.component.value}</span>
                )}
              </div>
              <div className="emde-eda-card-btns">
                {onInsertPinTable && compHit.component.pins.length > 0 && (
                  <button
                    type="button"
                    className="emde-eda-act-btn is-primary"
                    data-testid="eda-insert-pin-table-btn"
                    onClick={handleInsertComponentPinTable}
                    title="生成该器件的 Markdown 引脚分配表并插入光标处（支持校对自动核验）"
                  >
                    <Table2 size={12} />
                    <span>插入引脚表</span>
                  </button>
                )}
                {onHighlightInViewer && (
                  <button
                    type="button"
                    className="emde-eda-act-btn"
                    onClick={() => onHighlightInViewer([compHit.component.designator])}
                    title="在正文交互原理图中居中高亮该器件"
                  >
                    <Crosshair size={12} />
                    <span>定位</span>
                  </button>
                )}
              </div>
            </div>

            <div className="emde-eda-kv-grid">
              <div className="emde-eda-kv">
                <span className="emde-eda-k">工程</span>
                <span className="emde-eda-v" title={compHit.projectRelPath}>
                  {compHit.projectName}
                </span>
              </div>
              {compHit.component.footprint && (
                <div className="emde-eda-kv">
                  <span className="emde-eda-k">封装</span>
                  <span className="emde-eda-v">{compHit.component.footprint}</span>
                </div>
              )}
              {compHit.component.manufacturerPart && (
                <div className="emde-eda-kv">
                  <span className="emde-eda-k">型号</span>
                  <span className="emde-eda-v">{compHit.component.manufacturerPart}</span>
                </div>
              )}
              {compHit.component.sheetTitle && (
                <div className="emde-eda-kv">
                  <span className="emde-eda-k">图纸</span>
                  <span className="emde-eda-v">{compHit.component.sheetTitle}</span>
                </div>
              )}
            </div>

            <div className="emde-eda-section-title">
              引脚与网络连接 ({compHit.component.pins.length})
            </div>
            <div className="emde-eda-pin-table-wrap">
              <table className="emde-eda-pin-table">
                <thead>
                  <tr>
                    <th>Pin</th>
                    <th>名称</th>
                    <th>网络</th>
                    <th>固件</th>
                  </tr>
                </thead>
                <tbody>
                  {compHit.component.pins.map((p) => (
                    <tr key={`${p.pinNumber}-${p.pinName}`}>
                      <td className="emde-eda-mono">{p.pinNumber}</td>
                      <td className="emde-eda-mono">{p.pinName}</td>
                      <td>
                        {p.netName ? (
                          <button
                            type="button"
                            className="emde-eda-net-link"
                            onClick={() => navigateNet(p.netName!, compHit.projectId)}
                          >
                            {p.netName}
                          </button>
                        ) : (
                          <span className="emde-eda-nc">NC</span>
                        )}
                      </td>
                      <td>
                        {p.netName && (onTrackSymbol || onFindReferences) ? (
                          <button
                            type="button"
                            className="emde-eda-code-link"
                            title={`在固件代码中检索 ${p.netName}`}
                            onClick={() => {
                              if (onFindReferences) {
                                onFindReferences({ symbol: p.netName! });
                              } else {
                                onTrackSymbol?.(p.netName!);
                              }
                            }}
                          >
                            <Waypoints size={12} />
                          </button>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* VIEW 3: Net Detail */}
        {!loading && viewMode === "net" && netHit && (
          <div className="emde-eda-card">
            <div className="emde-eda-card-head">
              <div className="emde-eda-card-title">
                <GitCommitHorizontal size={14} className="emde-eda-head-ico is-net" />
                <span className="emde-eda-des">{netHit.net.name}</span>
                <span className="emde-eda-val">{netHit.net.endpoints.length} 端点</span>
              </div>
              {(onFindReferences || onTrackSymbol) && (
                <button
                  type="button"
                  className="emde-eda-act-btn"
                  onClick={() => {
                    if (onFindReferences) {
                      onFindReferences({ symbol: netHit.net.name });
                    } else {
                      onTrackSymbol?.(netHit.net.name);
                    }
                  }}
                >
                  <Waypoints size={12} />
                  <span>查代码引用</span>
                </button>
              )}
            </div>

            <div className="emde-eda-section-title">网络端点 ({netHit.projectName})</div>
            <div className="emde-eda-endpoint-list">
              {netHit.net.endpoints.map((ep, idx) => (
                <button
                  key={`${ep.designator}-${ep.pinNumber}-${idx}`}
                  type="button"
                  className="emde-eda-endpoint-row"
                  onClick={() => navigateComponent(ep.designator, netHit.projectId, true)}
                >
                  <span className="emde-eda-ep-des">{ep.designator}</span>
                  <span className="emde-eda-ep-pin">
                    Pin {ep.pinNumber}
                    {ep.pinName && ep.pinName !== ep.pinNumber ? ` (${ep.pinName})` : ""}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
