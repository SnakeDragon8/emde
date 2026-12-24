import type { ThemeMode } from "@/types/emde";
import { buildSandboxedSrcdoc } from "@/viewers/htmlSandboxUtils";
import { mountScrollPassthroughHost } from "@/viewers/scrollPassthroughHost";
import { ICON_SHIELD_12 } from "@/utils/icons";
import type { MediaDarkOverride, SandboxDarkMode } from "@/utils/darkMediaAdapt";

export interface HtmlSandboxMountOptions {
  code: string;
  lang: "html" | "svg";
  theme: ThemeMode;
  darkOverride?: MediaDarkOverride;
  previewContainer: HTMLElement;
  cspBadge: HTMLSpanElement;
  escBtn: HTMLButtonElement | null;
  initialHeight: number;
  onHeightChange: (height: number) => void;
  onNotifyInspector: () => void;
  onDoubleClickToSource: () => void;
}

export interface HtmlSandboxHandle {
  darkAdapt: SandboxDarkMode;
  autoDarkCandidate: boolean;
  deactivate: () => void;
  destroy: () => void;
}

export function mountHtmlSandboxPreview(opts: HtmlSandboxMountOptions): HtmlSandboxHandle {
  const built = buildSandboxedSrcdoc(opts.code, opts.lang, opts.theme, opts.darkOverride);
  const activeNonce = built.nonce;

  if (built.blockedExternalUrls.length > 0) {
    opts.cspBadge.style.display = "inline-flex";
    opts.cspBadge.innerHTML = `${ICON_SHIELD_12}<span>${built.blockedExternalUrls.length}</span>`;
    opts.cspBadge.title = `已离线拦截：\n${built.blockedExternalUrls.join("\n")}`;
  } else {
    opts.cspBadge.style.display = "none";
  }

  const iframe = document.createElement("iframe");
  iframe.className = "emde-sandbox-iframe";
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("data-dark-adapt", built.darkAdapt);
  iframe.srcdoc = built.srcdoc;
  iframe.style.height = `${opts.initialHeight}px`;

  let destroyed = false;
  let readyRaf = 0;
  let readyTimer: number | null = null;
  const markReady = () => {
    if (readyTimer !== null) {
      window.clearTimeout(readyTimer);
      readyTimer = null;
    }
    if (!destroyed) iframe.classList.add("is-ready");
  };
  iframe.addEventListener("load", () => {
    if (readyRaf) cancelAnimationFrame(readyRaf);
    readyRaf = requestAnimationFrame(() => {
      readyRaf = 0;
      markReady();
    });
  });
  readyTimer = window.setTimeout(markReady, 180);

  const host = mountScrollPassthroughHost({
    container: opts.previewContainer,
    content: iframe,
    overlayId: `html-sandbox-active:${activeNonce}`,
    escBtn: opts.escBtn,
    onActivate: opts.onNotifyInspector,
    onDoubleClick: opts.onDoubleClickToSource,
  });

  const messageHandler = (ev: MessageEvent) => {
    const data = ev.data as { type?: string; nonce?: string; height?: number } | null;
    if (
      data &&
      data.type === "emde-sandbox-height" &&
      data.nonce === activeNonce &&
      typeof data.height === "number"
    ) {
      const clamped = Math.max(80, Math.min(data.height, 960));
      opts.onHeightChange(clamped);
      iframe.style.height = `${clamped}px`;
      markReady();
    }
  };
  window.addEventListener("message", messageHandler);

  return {
    darkAdapt: built.darkAdapt,
    autoDarkCandidate: built.autoDarkCandidate,
    deactivate: () => host.deactivate(),
    destroy: () => {
      destroyed = true;
      if (readyRaf) {
        cancelAnimationFrame(readyRaf);
        readyRaf = 0;
      }
      if (readyTimer !== null) {
        window.clearTimeout(readyTimer);
        readyTimer = null;
      }
      host.destroy();
      window.removeEventListener("message", messageHandler);
    },
  };
}
