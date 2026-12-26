import type { PaletteCommand } from "@/layout/CommandPalette";
import { bridge } from "@/services/bridge";
import { modKey } from "@/utils/platform";
import type { RecentFileItem } from "@/services/session";
import type {
  EditorMode,
  OpenTab,
  ProjectCompileInfo,
  ReadingFontPreset,
  ReadingWidth,
  ThemeMode,
  ToastItem,
  TreeNode,
  ViewMode,
  WorkspaceDiscovery,
} from "@/types/emde";
import { makeBenchmarkDoc } from "./appPrefs";

export interface PaletteCommandDeps {
  recent: string[];
  recentFiles?: RecentFileItem[];
  theme: ThemeMode;
  fontPreset: ReadingFontPreset;
  readingWidth: ReadingWidth;
  editorMode: EditorMode;
  viewMode: ViewMode;
  sidebarOpen: boolean;
  rightSidebarOpen: boolean;
  autoSaveEnabled: boolean;
  onNewUntitled: () => void;
  onOpenFileDialog: () => void;
  onReopenClosedTab?: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onRevealActiveInExplorer?: () => void;
  onOpenDesktopIntegration: () => void;
  onExportInteractiveHtml?: () => void;
  onMountSvdFile?: () => void;
  onGenerateAgentRules?: (target: "agentsMd" | "claudeMd" | "cursorRule") => void;
  onToggleFullscreen: () => void;
  onPrint: () => void;
  onOpenFind: () => void;
  onOpenReplace: () => void;
  onOpenHistory: () => void;
  onToggleAutoSave: () => void;
  onToggleWrap?: () => void;
  wrapped?: boolean;
  onToggleEditorMode: () => void;
  onToggleSidebar: () => void;
  onToggleRightSidebar: () => void;
  onChangeViewMode: (mode: ViewMode) => void;
  onChangeTheme: (theme: ThemeMode) => void;
  onChangeFontPreset: (preset: ReadingFontPreset) => void;
  onChangeReadingWidth: (width: ReadingWidth) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomReset: () => void;
  onTriggerCustomCss: () => void;
  onOpenWorkspaceDialog: () => void;
  onOpenRecentFile?: (absPath: string) => void;
  onClearAllF8: () => void;
  onSyncAllDrifted: () => number;
  onSwitchWorkspace: (path: string) => void;
  onSetCompileInfo: (info: ProjectCompileInfo) => void;
  onSetWorkspace: (d: WorkspaceDiscovery) => void;
  onSetTree: (nodes: TreeNode[]) => void;
  onOpenBenchmarkTab: (tab: OpenTab) => void;
  pushLog: (source: string, message: string) => void;
  pushToast: (
    message: string,
    opts?: { tone?: ToastItem["tone"]; actionLabel?: string; onAction?: () => void }
  ) => void;
}

export function buildPaletteCommands(d: PaletteCommandDeps): PaletteCommand[] {
  return [
    {
      id: "cmd-new-untitled",
      label: "新建空白文档",
      category: "command",
      group: "文档",
      keywords: "new file untitled xinjian kongbai",
      shortcut: modKey("N"),
      run: d.onNewUntitled,
    },
    {
      id: "cmd-open-file",
      label: "打开单个文件…",
      category: "command",
      group: "文档",
      keywords: "open file markdown dakai wenjian",
      shortcut: modKey("O"),
      run: d.onOpenFileDialog,
    },
    ...(d.onReopenClosedTab
      ? [
          {
            id: "cmd-reopen-closed-tab",
            label: "重新打开已关闭的标签页",
            category: "command" as const,
            group: "文档",
            keywords: "reopen closed tab undo chongxin dakai guanbi biaoqian",
            shortcut: modKey("Shift+T"),
            run: d.onReopenClosedTab,
          },
        ]
      : []),
    {
      id: "cmd-save",
      label: "保存文档",
      category: "command",
      group: "文档",
      keywords: "save baocun write",
      shortcut: modKey("S"),
      run: d.onSave,
    },
    {
      id: "cmd-save-as",
      label: "另存为…",
      category: "command",
      group: "文档",
      keywords: "save as lingcunwei export",
      shortcut: modKey("Shift+S"),
      run: d.onSaveAs,
    },
    ...(d.onRevealActiveInExplorer
      ? [
          {
            id: "cmd-reveal-explorer",
            label: "在资源管理器中显示当前文件",
            category: "command" as const,
            group: "文档",
            keywords: "reveal explorer folder show ziyuan guanliqi",
            run: d.onRevealActiveInExplorer,
          },
        ]
      : []),
    {
      id: "cmd-export-pdf",
      label: "打印 / 导出 PDF",
      category: "command",
      group: "文档",
      keywords: "print export pdf dayin daochu",
      shortcut: modKey("P"),
      run: d.onPrint,
    },
    ...(d.onExportInteractiveHtml
      ? [
          {
            id: "cmd-export-html",
            label: "导出单文件交互式 HTML…",
            category: "command" as const,
            group: "文档",
            keywords: "export html offline interactive viewer share daochu fenxiang",
            run: d.onExportInteractiveHtml,
          },
        ]
      : []),
    {
      id: "cmd-find",
      label: "页内查找",
      category: "command",
      group: "文档",
      keywords: "find search chazhao",
      shortcut: modKey("F"),
      run: d.onOpenFind,
    },
    {
      id: "cmd-replace",
      label: "查找并替换",
      category: "command",
      group: "文档",
      keywords: "replace tihuan",
      shortcut: modKey("H"),
      run: d.onOpenReplace,
    },
    {
      id: "cmd-local-history",
      label: "查看本地历史快照",
      category: "command",
      group: "文档",
      keywords: "history snapshot lishi kuaizhao",
      run: d.onOpenHistory,
    },
    {
      id: "cmd-autosave",
      label: d.autoSaveEnabled ? "自动保存：已开启（点击关闭）" : "自动保存：已关闭（点击开启）",
      category: "command",
      group: "文档",
      keywords: "autosave zidongbaocun",
      run: d.onToggleAutoSave,
    },
    d.onToggleWrap ? {
      id: "cmd-toggle-wrap",
      label: d.wrapped ? "取消自动折行" : "自动折行",
      category: "command",
      group: "视图与外观",
      keywords: "word wrap zhehang",
      run: d.onToggleWrap,
    } : {
      id: "cmd-toggle-source",
      label: d.editorMode === "wysiwyg" ? "切换源码模式" : "切换渲染模式",
      category: "command",
      group: "视图与外观",
      keywords: "source wysiwyg markdown yuanma xuanran",
      shortcut: modKey("/"),
      run: d.onToggleEditorMode,
    },
    {
      id: "cmd-toggle-left",
      label: d.sidebarOpen ? "收起左侧栏" : "展开左侧栏",
      category: "command",
      group: "视图与外观",
      keywords: "sidebar left files outline celan wenjian mulu",
      shortcut: modKey("B"),
      run: d.onToggleSidebar,
    },
    {
      id: "cmd-toggle-right",
      label: d.rightSidebarOpen && d.viewMode !== "write" ? "收起工程分屏" : "展开工程分屏",
      category: "command",
      group: "视图与外观",
      keywords: "inspector right split context struct fenping",
      shortcut: modKey("Shift+B"),
      run: d.onToggleRightSidebar,
    },
    {
      id: "cmd-mode-write",
      label: "视图：专注写",
      category: "command",
      group: "视图与外观",
      keywords: "write focus zhuanzhu",
      detail: d.viewMode === "write" ? "当前" : undefined,
      run: () => d.onChangeViewMode("write"),
    },
    {
      id: "cmd-mode-read",
      label: "视图：深度读",
      category: "command",
      group: "视图与外观",
      keywords: "read shendu",
      detail: d.viewMode === "read" ? "当前" : undefined,
      run: () => d.onChangeViewMode("read"),
    },
    {
      id: "cmd-mode-proofread",
      label: "视图：校对",
      category: "command",
      group: "视图与外观",
      keywords: "proofread check jiaodui",
      detail: d.viewMode === "proofread" ? "当前" : undefined,
      run: () => d.onChangeViewMode("proofread"),
    },
    {
      id: "cmd-theme-light",
      label: "主题：亮色纸面 (Light)",
      category: "command",
      group: "视图与外观",
      keywords: "theme light liangse zhuti",
      detail: d.theme === "light" ? "当前" : undefined,
      run: () => d.onChangeTheme("light"),
    },
    {
      id: "cmd-theme-sepia",
      label: "主题：暖纸护眼 (Sepia)",
      category: "command",
      group: "视图与外观",
      keywords: "theme sepia huyan zhuti",
      detail: d.theme === "sepia" ? "当前" : undefined,
      run: () => d.onChangeTheme("sepia"),
    },
    {
      id: "cmd-theme-dark",
      label: "主题：暗色岩黑 (Dark)",
      category: "command",
      group: "视图与外观",
      keywords: "theme dark anse zhuti",
      detail: d.theme === "dark" ? "当前" : undefined,
      run: () => d.onChangeTheme("dark"),
    },
    {
      id: "cmd-font-sans",
      label: "字体：现代无衬线",
      category: "command",
      group: "视图与外观",
      keywords: "font sans ziti",
      detail: d.fontPreset === "sans" ? "当前" : undefined,
      run: () => d.onChangeFontPreset("sans"),
    },
    {
      id: "cmd-font-serif",
      label: "字体：书卷衬线",
      category: "command",
      group: "视图与外观",
      keywords: "font serif ziti",
      detail: d.fontPreset === "serif" ? "当前" : undefined,
      run: () => d.onChangeFontPreset("serif"),
    },
    {
      id: "cmd-font-mono",
      label: "字体：等宽工程",
      category: "command",
      group: "视图与外观",
      keywords: "font mono ziti",
      detail: d.fontPreset === "mono" ? "当前" : undefined,
      run: () => d.onChangeFontPreset("mono"),
    },
    {
      id: "cmd-width-standard",
      label: "栏宽：标准（随字号自适应）",
      category: "command",
      group: "视图与外观",
      keywords: "width standard lankuan biaozhun 栏宽 标准",
      detail: d.readingWidth === "standard" ? "当前" : undefined,
      run: () => d.onChangeReadingWidth("standard"),
    },
    {
      id: "cmd-width-wide",
      label: "栏宽：宽幅",
      category: "command",
      group: "视图与外观",
      keywords: "width wide lankuan kuanfu 栏宽 宽幅",
      detail: d.readingWidth === "wide" ? "当前" : undefined,
      run: () => d.onChangeReadingWidth("wide"),
    },
    {
      id: "cmd-width-full",
      label: "栏宽：铺满（全宽）",
      category: "command",
      group: "视图与外观",
      keywords: "width full lankuan puman quankuan 栏宽 铺满 全宽",
      detail: d.readingWidth === "full" ? "当前" : undefined,
      run: () => d.onChangeReadingWidth("full"),
    },
    {
      id: "cmd-zoom-in",
      label: "放大字号",
      category: "command",
      group: "视图与外观",
      keywords: "zoom in font size fangda zihao",
      shortcut: modKey("+"),
      run: d.onZoomIn,
    },
    {
      id: "cmd-zoom-out",
      label: "缩小字号",
      category: "command",
      group: "视图与外观",
      keywords: "zoom out font size suoxiao zihao",
      shortcut: modKey("-"),
      run: d.onZoomOut,
    },
    {
      id: "cmd-zoom-reset",
      label: "重置字号 (16px)",
      category: "command",
      group: "视图与外观",
      keywords: "zoom reset font size chongzhi zihao",
      shortcut: modKey("0"),
      run: d.onZoomReset,
    },
    {
      id: "cmd-custom-css",
      label: "加载自定义 CSS 主题",
      category: "command",
      group: "视图与外观",
      keywords: "css custom theme",
      run: d.onTriggerCustomCss,
    },
    {
      id: "cmd-fullscreen",
      label: "切换全屏模式",
      category: "command",
      group: "视图与外观",
      keywords: "fullscreen quanping f11",
      shortcut: "F11",
      run: d.onToggleFullscreen,
    },
    {
      id: "cmd-open-workspace",
      label: "打开目录 / 切换工作区",
      category: "command",
      group: "工程",
      keywords: "open folder workspace dakai mulu gongzuoqu",
      shortcut: modKey("Shift+O"),
      run: d.onOpenWorkspaceDialog,
    },
    {
      id: "cmd-desktop-integration",
      label: "Windows 系统集成（默认 .md 打开方式 / 右键菜单 / PATH）",
      category: "command",
      group: "工程",
      keywords: "windows association default md context menu path guanlian dakai fangshi youjian",
      run: d.onOpenDesktopIntegration,
    },
    {
      id: "cmd-sync-drifted",
      label: "同步当前文档所有漂移源码",
      category: "command",
      group: "工程",
      keywords: "drift sync tongbu piaoyi",
      run: () => {
        const n = d.onSyncAllDrifted();
        if (n > 0) {
          d.pushToast(`已同步 ${n} 处漂移源码（Ctrl+Z 可撤回）`, { tone: "success" });
        } else {
          d.pushToast("当前文档所有源码锚点均已同步", { tone: "info" });
        }
      },
    },
    {
      id: "cmd-refresh-compile-db",
      label: "刷新工程编译库 (Keil / IAR → compile_commands)",
      category: "command",
      group: "工程",
      keywords: "compile commands keil iar clangd bianyi",
      run: () => {
        void bridge.ensureCodeProject(true).then((info) => {
          d.onSetCompileInfo(info);
          d.pushLog("code", `编译库已刷新: ${info.sourceKind} (${info.fileCount} files)`);
          d.pushToast(
            info.sourceKind === "none"
              ? "未发现 Keil/IAR 工程或 compile_commands.json"
              : `已就绪：${info.sourceKind} · ${info.targetTriple} (${info.fileCount} 文件)`,
            { tone: info.sourceKind === "none" ? "warning" : "success" }
          );
        });
      },
    },
    ...(d.onMountSvdFile
      ? [
          {
            id: "cmd-mount-svd",
            label: "挂载本地 .svd 芯片寄存器定义…",
            category: "command" as const,
            group: "工程",
            keywords: "svd cmsis register chip mount guazai jicunqi",
            run: d.onMountSvdFile,
          },
        ]
      : []),
    ...(d.onGenerateAgentRules
      ? [
          {
            id: "cmd-agent-rules-agents",
            label: "生成 Agent 协作规则（写入 AGENTS.md）",
            category: "command" as const,
            group: "工程",
            keywords: "agent rules agents md annotation ai xiezuo guize",
            run: () => d.onGenerateAgentRules?.("agentsMd"),
          },
          {
            id: "cmd-agent-rules-claude",
            label: "生成 Claude 协作规则（写入 CLAUDE.md）",
            category: "command" as const,
            group: "工程",
            keywords: "agent rules claude md annotation ai",
            run: () => d.onGenerateAgentRules?.("claudeMd"),
          },
          {
            id: "cmd-agent-rules-cursor",
            label: "生成 Cursor 协作规则（.cursor/rules/emde.mdc）",
            category: "command" as const,
            group: "工程",
            keywords: "agent rules cursor mdc annotation ai",
            run: () => d.onGenerateAgentRules?.("cursorRule"),
          },
        ]
      : []),
    {
      id: "cmd-clear-f8",
      label: "清除 F8 高亮",
      category: "command",
      group: "工程",
      keywords: "f8 highlight clear gaoliang",
      run: d.onClearAllF8,
    },
    {
      id: "cmd-init-ws",
      label: "初始化 .emde/workspace.json",
      category: "command",
      group: "工程",
      keywords: "init workspace config chushihua",
      run: () => {
        void bridge.initWorkspaceDir().then((discovery) => {
          d.onSetWorkspace(discovery);
          void bridge.listWorkspaceTree().then(d.onSetTree);
          d.pushToast("已初始化 .emde/workspace.json", { tone: "success" });
        });
      },
    },
    ...(import.meta.env.DEV
      ? [
          {
            id: "cmd-bench-5k",
            label: "打开 5,000 行基准文档",
            category: "command" as const,
            group: "工程",
            keywords: "benchmark 5000 jizhun",
            run: () => {
              const content = makeBenchmarkDoc();
              const relPath = "docs/benchmark_5000_lines.md";
              void bridge
                .writeMarkdownFile(relPath, content)
                .then(async () => {
                  const nodes = await bridge.listWorkspaceTree();
                  d.onSetTree(nodes);
                  d.onOpenBenchmarkTab({
                    id: relPath,
                    relPath,
                    name: "benchmark_5000_lines.md",
                    content,
                    savedContent: content,
                    dirty: false,
                  });
                })
                .catch((err) => {
                  d.pushToast(`生成基准文档失败：${String(err)}`, { tone: "warning" });
                });
            },
          },
        ]
      : []),
    ...(d.recentFiles ?? []).map(
      (item): PaletteCommand => ({
        id: "recent-file:" + item.absPath,
        label: item.name,
        detail: item.absPath,
        category: "command",
        group: "最近文件",
        keywords: `recent file zuijin ${item.name}`,
        run: () => d.onOpenRecentFile?.(item.absPath),
      })
    ),
    ...d.recent.map(
      (path): PaletteCommand => ({
        id: "recent:" + path,
        label: "最近工作区",
        detail: path,
        category: "command",
        group: "最近工作区",
        keywords: "recent workspace zuijin",
        run: () => d.onSwitchWorkspace(path),
      })
    ),
  ];
}
