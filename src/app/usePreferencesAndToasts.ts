import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RightPanelTab } from "@/layout/RightInspector";
import { bridge } from "@/services/bridge";
import type {
  EditorMode,
  EngineLogEntry,
  ReadingFontPreset,
  ReadingWidth,
  ThemeMode,
  ToastItem,
  ViewMode,
} from "@/types/emde";
import {
  FONT_SIZE_DEFAULT,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  LEFT_WIDTH_DEFAULT,
  LEFT_WIDTH_MAX,
  LEFT_WIDTH_MIN,
  RIGHT_WIDTH_DEFAULT,
  RIGHT_WIDTH_EXPANDED_MIN,
  RIGHT_WIDTH_MAX,
  RIGHT_WIDTH_MIN,
  THEME_WINDOW_BG,
  nowClock,
  readNumPref,
  readPref,
} from "./appPrefs";

export type PushToastOptions = {
  actionLabel?: string;
  onAction?: () => void;
  tone?: ToastItem["tone"];
  ms?: number;
  dismissOnUndo?: boolean;
};

export type PushToastFn = (message: string, opts?: PushToastOptions) => void;
export type PushLogFn = (source: string, message: string) => void;

export function usePreferencesAndToasts() {
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem("emde:sidebarOpen") !== "false";
    } catch {
      return true;
    }
  });
  const [rightSidebarOpen, setRightSidebarOpen] = useState(false);
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>("context");
  const sidebarBeforeWriteRef = useRef<boolean>(true);
  const rightBeforeWriteRef = useRef<boolean>(false);
  const rightBeforeProofreadRef = useRef<boolean>(false);

  const [leftWidth, setLeftWidth] = useState<number>(() =>
    readNumPref("emde:leftWidth", LEFT_WIDTH_DEFAULT, LEFT_WIDTH_MIN, LEFT_WIDTH_MAX)
  );
  const [rightWidth, setRightWidth] = useState<number>(() =>
    readNumPref("emde:rightWidth", RIGHT_WIDTH_DEFAULT, RIGHT_WIDTH_MIN, RIGHT_WIDTH_MAX)
  );
  const rightWidthRef = useRef<number>(rightWidth);
  const rightPrevWidthRef = useRef<number>(RIGHT_WIDTH_DEFAULT);
  useLayoutEffect(() => {
    rightWidthRef.current = rightWidth;
  }, [rightWidth]);

  const suppressSidebarPersistRef = useRef(false);
  const sidebarOpenRef = useRef(sidebarOpen);
  useLayoutEffect(() => {
    sidebarOpenRef.current = sidebarOpen;
  }, [sidebarOpen]);

  const [viewMode, setViewMode] = useState<ViewMode>("read");
  const [markdownMode, setEditorMode] = useState<EditorMode>("wysiwyg");
  const [theme, setTheme] = useState<ThemeMode>(() =>
    readPref("emde:theme", "light", ["light", "dark", "sepia"])
  );
  const themeRef = useRef<ThemeMode>(theme);
  useLayoutEffect(() => {
    themeRef.current = theme;
  }, [theme]);

  const [fontPreset, setFontPreset] = useState<ReadingFontPreset>(() =>
    readPref("emde:fontPreset", "sans", ["sans", "serif", "mono"])
  );
  const [readingWidth, setReadingWidth] = useState<ReadingWidth>(() =>
    readPref("emde:readingWidth", "standard", ["standard", "wide", "full"])
  );
  const [fontSize, setFontSize] = useState<number>(() =>
    readNumPref("emde:fontSize", FONT_SIZE_DEFAULT, FONT_SIZE_MIN, FONT_SIZE_MAX)
  );
  const [autoSaveEnabled, setAutoSaveEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem("emde:autoSave") !== "false";
    } catch {
      return true;
    }
  });

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastTimersRef = useRef<Map<string, number>>(new Map());
  const [logs, setLogs] = useState<EngineLogEntry[]>(() => [
    {
      id: "boot-1",
      time: nowClock(),
      source: "core",
      message: "Tauri v2 就绪",
    },
  ]);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const tid of timers.values()) window.clearTimeout(tid);
      timers.clear();
    };
  }, []);

  const pushLog: PushLogFn = useCallback((source: string, message: string) => {
    setLogs((prev) => [
      ...prev.slice(-40),
      { id: `${Date.now()}-${Math.random()}`, time: nowClock(), source, message },
    ]);
  }, []);

  const pushToast: PushToastFn = useCallback((message: string, opts?: PushToastOptions) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [
      ...prev.slice(-3),
      {
        id,
        message,
        actionLabel: opts?.actionLabel,
        onAction: opts?.onAction,
        tone: opts?.tone || "info",
        dismissOnUndo: opts?.dismissOnUndo,
      },
    ]);
    const delay = opts?.ms ?? (opts?.actionLabel ? 7500 : 2400);
    const tid = window.setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, delay);
    toastTimersRef.current.set(id, tid);
  }, []);

  const dismissToast = useCallback((id: string) => {
    const tid = toastTimersRef.current.get(id);
    if (tid !== undefined) {
      window.clearTimeout(tid);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const dismissUndoToasts = useCallback(() => {
    setToasts((prev) =>
      prev.some((t) => t.dismissOnUndo) ? prev.filter((t) => !t.dismissOnUndo) : prev
    );
  }, []);

  // Apply reading theme, font preset, width, and font size to <html> and native window backdrop
  useEffect(() => {
    const rootEl = document.documentElement;
    rootEl.setAttribute("data-theme", theme);
    rootEl.setAttribute("data-font-preset", fontPreset);
    rootEl.setAttribute("data-reading-width", readingWidth);
    rootEl.style.setProperty("--emde-doc-font-size", `${fontSize}px`);
    rootEl.style.setProperty("--emde-code-font-size", `${Math.max(12, fontSize - 1.5)}px`);
    rootEl.style.backgroundColor = THEME_WINDOW_BG[theme];
    void bridge.setWindowTheme(theme);
    try {
      localStorage.setItem("emde:theme", theme);
      localStorage.setItem("emde:fontPreset", fontPreset);
      localStorage.setItem("emde:readingWidth", readingWidth);
      localStorage.setItem("emde:fontSize", String(fontSize));
    } catch {
      // ignore
    }
  }, [theme, fontPreset, readingWidth, fontSize]);

  // Persist sidebar visibility & widths (skipping temporary auto-collapse during Focus Write or standalone launch)
  useEffect(() => {
    if (suppressSidebarPersistRef.current) {
      suppressSidebarPersistRef.current = false;
      return;
    }
    if (viewMode === "write") return;
    try {
      localStorage.setItem("emde:sidebarOpen", String(sidebarOpen));
    } catch {
      // ignore
    }
  }, [sidebarOpen, viewMode]);

  const persistSidebarWidths = useCallback((nextLeft: number, nextRight: number) => {
    try {
      localStorage.setItem("emde:leftWidth", String(nextLeft));
      localStorage.setItem("emde:rightWidth", String(nextRight));
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("emde:autoSave", String(autoSaveEnabled));
    } catch {
      // ignore
    }
  }, [autoSaveEnabled]);

  const collapseSidebarWithoutPersist = useCallback(() => {
    if (sidebarOpenRef.current) {
      suppressSidebarPersistRef.current = true;
      setSidebarOpen(false);
    }
  }, []);

  // Three-state view mode transitions:
  // - Focus Write collapses both sidebars & restores them on exit.
  // - Proofread opens the right workbench & restores prior state on return to Read.
  const handleChangeViewMode = useCallback(
    (nextMode: ViewMode) => {
      if (nextMode === "write" && viewMode !== "write") {
        sidebarBeforeWriteRef.current = sidebarOpen;
        rightBeforeWriteRef.current =
          viewMode === "proofread" ? rightBeforeProofreadRef.current : rightSidebarOpen;
        setSidebarOpen(false);
        setRightSidebarOpen(false);
      } else if (nextMode !== "write" && viewMode === "write") {
        setSidebarOpen(sidebarBeforeWriteRef.current);
        if (nextMode === "proofread") {
          rightBeforeProofreadRef.current = rightBeforeWriteRef.current;
          setRightSidebarOpen(true);
        } else {
          setRightSidebarOpen(rightBeforeWriteRef.current);
        }
      } else if (nextMode === "proofread" && viewMode !== "proofread") {
        rightBeforeProofreadRef.current = rightSidebarOpen;
        setRightSidebarOpen(true);
      } else if (nextMode === "read" && viewMode === "proofread") {
        setRightSidebarOpen(rightBeforeProofreadRef.current);
      }
      setViewMode(nextMode);
    },
    [viewMode, sidebarOpen, rightSidebarOpen]
  );

  // Sidebar drag resize (with unmount safety cleanup)
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
    };
  }, []);

  const startResize = useCallback(
    (side: "left" | "right", startX: number) => {
      resizeCleanupRef.current?.();
      const startW = side === "left" ? leftWidth : rightWidth;
      let latestWidth = startW;
      let rafId = 0;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      const applyWidth = () => {
        rafId = 0;
        if (side === "left") {
          setLeftWidth(latestWidth);
        } else {
          setRightWidth(latestWidth);
        }
      };

      const onMove = (ev: MouseEvent) => {
        const delta = ev.clientX - startX;
        latestWidth =
          side === "left"
            ? Math.max(LEFT_WIDTH_MIN, Math.min(LEFT_WIDTH_MAX, startW + delta))
            : Math.max(RIGHT_WIDTH_MIN, Math.min(RIGHT_WIDTH_MAX, startW - delta));
        if (!rafId) {
          rafId = requestAnimationFrame(applyWidth);
        }
      };

      const onUp = () => {
        resizeCleanupRef.current = null;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
          applyWidth();
        }
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onUp);
        // Persist sidebar widths once at drag end instead of synchronous localStorage writes per mousemove
        persistSidebarWidths(
          side === "left" ? latestWidth : leftWidth,
          side === "right" ? latestWidth : rightWidthRef.current
        );
      };

      resizeCleanupRef.current = onUp;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onUp);
    },
    [leftWidth, persistSidebarWidths, rightWidth]
  );

  const isRightExpandedWidth = rightWidth >= RIGHT_WIDTH_EXPANDED_MIN;
  const handleToggleExpandRightWidth = useCallback(() => {
    const cur = rightWidthRef.current;
    let nextRight: number;
    if (cur >= RIGHT_WIDTH_EXPANDED_MIN) {
      nextRight = Math.max(360, Math.min(540, rightPrevWidthRef.current || RIGHT_WIDTH_DEFAULT));
    } else {
      rightPrevWidthRef.current = cur;
      nextRight = Math.round(Math.min(RIGHT_WIDTH_MAX, Math.max(620, window.innerWidth * 0.46)));
    }
    setRightWidth(nextRight);
    persistSidebarWidths(leftWidth, nextRight);
  }, [leftWidth, persistSidebarWidths]);

  const handleAdjustFontSize = useCallback((delta: number) => {
    setFontSize((s) => Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, s + delta)));
  }, []);

  const handleResetFontSize = useCallback(() => setFontSize(FONT_SIZE_DEFAULT), []);

  const handleToggleReadingWidth = useCallback(() => {
    setReadingWidth((w) => (w === "standard" ? "wide" : w === "wide" ? "full" : "standard"));
  }, []);

  const handleLoadCustomCss = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = () => {
        let styleEl = document.getElementById("emde-custom-theme-style");
        if (!styleEl) {
          styleEl = document.createElement("style");
          styleEl.id = "emde-custom-theme-style";
          document.head.appendChild(styleEl);
        }
        styleEl.textContent = String(reader.result || "");
        pushToast(`已应用 ${file.name}`, { tone: "success" });
      };
      reader.readAsText(file);
    },
    [pushToast]
  );

  return {
    sidebarOpen,
    setSidebarOpen,
    rightSidebarOpen,
    setRightSidebarOpen,
    rightPanelTab,
    setRightPanelTab,
    leftWidth,
    rightWidth,
    isRightExpandedWidth,
    viewMode,
    setViewMode,
    markdownMode,
    setEditorMode,
    theme,
    setTheme,
    themeRef,
    fontPreset,
    setFontPreset,
    readingWidth,
    setReadingWidth,
    fontSize,
    setFontSize,
    autoSaveEnabled,
    setAutoSaveEnabled,
    toasts,
    logs,
    pushLog,
    pushToast,
    dismissToast,
    dismissUndoToasts,
    collapseSidebarWithoutPersist,
    handleChangeViewMode,
    startResize,
    handleToggleExpandRightWidth,
    handleAdjustFontSize,
    handleResetFontSize,
    handleToggleReadingWidth,
    handleLoadCustomCss,
  };
}
