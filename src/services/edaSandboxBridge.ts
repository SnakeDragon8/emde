import type { EasyEdaDocumentInfo } from "@/services/edaHelper";

export interface SandboxedEdaExportResult {
  format: "png" | "svg";
  width: number;
  height: number;
  dataURL: string;
}

export interface SandboxedEdaViewerClient {
  loadProject: (bytes: Uint8Array, fileName: string, projectId: string) => Promise<void>;
  listDocuments: () => Promise<EasyEdaDocumentInfo[]>;
  open: (nodeId: string) => Promise<void>;
  selectByDesignators: (designators: string[]) => Promise<number>;
  setTheme: (theme: "light" | "dark") => Promise<void>;
  fit: () => Promise<void>;
  exportImage: (options?: {
    nodeId?: string;
    format?: "png" | "svg";
    width?: number;
    height?: number;
    padding?: number;
    pixelRatio?: number;
  }) => Promise<SandboxedEdaExportResult>;
  destroy: () => void;
}

let cachedViewerHtmlPromise: Promise<string> | null = null;

function fetchEasyEdaViewerHtml(): Promise<string> {
  if (!cachedViewerHtmlPromise) {
    cachedViewerHtmlPromise = fetch("/vendor/easyeda-viewer.html").then(async (resp) => {
      if (!resp.ok) {
        cachedViewerHtmlPromise = null;
        throw new Error(`加载 easyeda-viewer 失败 (HTTP ${resp.status})`);
      }
      return resp.text();
    });
  }
  return cachedViewerHtmlPromise;
}

function buildRpcBridgeScript(token: string, initialTheme: "light" | "dark"): string {
  const safeToken = JSON.stringify(token);
  const safeTheme = JSON.stringify(initialTheme);
  return `<script type="module">
(function () {
  const TOKEN = ${safeToken};
  const INIT_THEME = ${safeTheme};
  let booted = false;

  function reply(msg) {
    try {
      window.parent.postMessage(msg, "*");
    } catch {}
  }

  function applyCanvasChrome(api) {
    try {
      if (typeof api.setChrome === "function") {
        api.setChrome({
          toolbar: false,
          left: false,
          right: false,
          status: false,
          annotations: false,
        });
      }
      if (typeof api.setLang === "function") api.setLang("zh");
      if (typeof api.setTheme === "function") api.setTheme(INIT_THEME);
      document.documentElement.dataset.theme = INIT_THEME;
      document.documentElement.lang = "zh-CN";
    } catch {}
  }

  function boot() {
    if (booted) return;
    const api = window.easyedaViewer;
    if (!api) return;
    booted = true;
    applyCanvasChrome(api);
    reply({ source: "emde-eda-rpc-ready", token: TOKEN });
  }

  window.addEventListener("message", async (ev) => {
    const data = ev.data;
    if (!data || data.source !== "emde-eda-rpc" || data.token !== TOKEN) return;
    const id = data.id;
    const api = window.easyedaViewer;
    if (!api) {
      reply({ source: "emde-eda-rpc-reply", token: TOKEN, id, ok: false, error: "easyedaViewer 未就绪" });
      return;
    }
    try {
      let result = null;
      switch (data.method) {
        case "loadProject": {
          const buf = data.payload && data.payload.buffer;
          const fileName = String((data.payload && data.payload.fileName) || "project.epro2");
          const projectId = String((data.payload && data.payload.projectId) || fileName);
          const file = new File([new Uint8Array(buf)], fileName, { type: "application/zip" });
          await api.loadProject([file], { projectId });
          applyCanvasChrome(api);
          break;
        }
        case "listDocuments":
          result = api.listDocuments();
          break;
        case "open":
          await api.open(String(data.payload || ""));
          break;
        case "selectByDesignators":
          result = await api.selectByDesignators(Array.isArray(data.payload) ? data.payload : []);
          break;
        case "setTheme": {
          const next = data.payload === "dark" ? "dark" : "light";
          api.setTheme(next);
          document.documentElement.dataset.theme = next;
          break;
        }
        case "fit":
          api.fit();
          break;
        case "exportImage": {
          const exp = await api.exportImage(data.payload || {});
          result = {
            format: exp.format,
            width: exp.width,
            height: exp.height,
            dataURL: exp.dataURL,
          };
          break;
        }
        default:
          throw new Error("Unsupported method: " + String(data.method));
      }
      reply({ source: "emde-eda-rpc-reply", token: TOKEN, id, ok: true, result });
    } catch (err) {
      reply({
        source: "emde-eda-rpc-reply",
        token: TOKEN,
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  if (window.easyedaViewer) {
    boot();
  } else {
    window.addEventListener("easyeda-annotations-ready", boot, { once: true });
  }
})();
</script>`;
}

function injectBridgeIntoViewerHtml(
  rawHtml: string,
  token: string,
  initialTheme: "light" | "dark"
): string {
  const scriptTag = buildRpcBridgeScript(token, initialTheme);
  const closeBodyIdx = rawHtml.lastIndexOf("</body>");
  if (closeBodyIdx >= 0) {
    return `${rawHtml.slice(0, closeBodyIdx)}${scriptTag}${rawHtml.slice(closeBodyIdx)}`;
  }
  return `${rawHtml}${scriptTag}`;
}

/**
 * Mounts EasyEDA Pro viewer inside an opaque-origin sandboxed iframe (`sandbox="allow-scripts"`,
 * intentionally WITHOUT `allow-same-origin`) so untrusted `.epro2` / `.epro` files can never reach
 * `window.parent.__TAURI_INTERNALS__`, storage, or parent DOM.
 */
export async function mountSandboxedEdaViewer(opts: {
  iframe: HTMLIFrameElement;
  initialTheme: "light" | "dark";
  timeoutMs?: number;
}): Promise<SandboxedEdaViewerClient> {
  const { iframe, initialTheme, timeoutMs = 15000 } = opts;
  const rawHtml = await fetchEasyEdaViewerHtml();
  const token = `eda-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  // Strict opaque origin: scripts execute inside iframe, zero access to parent Tauri origin.
  iframe.setAttribute("sandbox", "allow-scripts");

  let reqSeq = 0;
  let destroyed = false;
  const pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: number }
  >();

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const readyTimer = window.setTimeout(() => {
    rejectReady(new Error("加载沙箱 easyeda-viewer 超时"));
  }, timeoutMs);

  const onMessage = (ev: MessageEvent) => {
    if (ev.source !== iframe.contentWindow) return;
    const data = ev.data as
      | {
          source?: string;
          token?: string;
          id?: number;
          ok?: boolean;
          result?: unknown;
          error?: string;
        }
      | null;
    if (!data || data.token !== token) return;
    if (data.source === "emde-eda-rpc-ready") {
      window.clearTimeout(readyTimer);
      resolveReady();
      return;
    }
    if (data.source === "emde-eda-rpc-reply" && typeof data.id === "number") {
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      window.clearTimeout(entry.timer);
      if (data.ok) entry.resolve(data.result);
      else entry.reject(new Error(data.error || "easyeda-viewer 调用失败"));
    }
  };

  window.addEventListener("message", onMessage);

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    window.clearTimeout(readyTimer);
    window.removeEventListener("message", onMessage);
    for (const entry of pending.values()) {
      window.clearTimeout(entry.timer);
      entry.reject(new Error("easyeda-viewer 已销毁"));
    }
    pending.clear();
    try {
      iframe.srcdoc = "";
    } catch {
      // ignore
    }
  };

  iframe.srcdoc = injectBridgeIntoViewerHtml(rawHtml, token, initialTheme);

  try {
    await readyPromise;
  } catch (err) {
    destroy();
    throw err;
  }

  const call = <T>(
    method: string,
    payload?: unknown,
    transfer?: Transferable[],
    callTimeoutMs = 20000
  ): Promise<T> => {
    if (destroyed || !iframe.contentWindow) {
      return Promise.reject(new Error("easyeda-viewer 不可用"));
    }
    const id = ++reqSeq;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(id);
        reject(new Error(`easyeda-viewer ${method} 超时`));
      }, callTimeoutMs);
      pending.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
      });
      iframe.contentWindow!.postMessage(
        { source: "emde-eda-rpc", token, id, method, payload },
        "*",
        transfer
      );
    });
  };

  return {
    async loadProject(bytes, fileName, projectId) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await call<void>(
        "loadProject",
        { buffer: copy.buffer, fileName, projectId },
        [copy.buffer],
        30000
      );
    },
    listDocuments() {
      return call<EasyEdaDocumentInfo[]>("listDocuments");
    },
    async open(nodeId) {
      await call<void>("open", nodeId);
    },
    selectByDesignators(designators) {
      return call<number>("selectByDesignators", designators);
    },
    async setTheme(theme) {
      await call<void>("setTheme", theme);
    },
    async fit() {
      await call<void>("fit");
    },
    exportImage(options) {
      return call<SandboxedEdaExportResult>("exportImage", options ?? {}, undefined, 25000);
    },
    destroy,
  };
}
