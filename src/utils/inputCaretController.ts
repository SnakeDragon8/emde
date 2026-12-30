import { bridge, hasNativeIpc } from "@/services/bridge";
import type { CaretMode, InputStateMode } from "@/types/emde";

export interface CaretSnapshot {
  inputState: InputStateMode;
  caretMode: CaretMode;
  nativeDebug?: string;
}

type CaretListener = (snap: CaretSnapshot) => void;

const MIRROR_STYLE_PROPS: Array<keyof CSSStyleDeclaration> = [
  "direction",
  "boxSizing",
  "width",
  "overflowX",
  "overflowY",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "fontStyle",
  "fontVariant",
  "fontVariantLigatures",
  "fontVariantNumeric",
  "fontFeatureSettings",
  "fontKerning",
  "fontWeight",
  "fontStretch",
  "fontSize",
  "lineHeight",
  "fontFamily",
  "textAlign",
  "textTransform",
  "textIndent",
  "textRendering",
  "letterSpacing",
  "wordSpacing",
  "tabSize",
];

const CJK_RE = /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/;

function isTextInputEl(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false;
  if (el.tagName === "TEXTAREA") return true;
  if (el.tagName === "INPUT") {
    const type = (el as HTMLInputElement).type || "text";
    return ["text", "search", "url", "email", "password", "tel"].includes(type);
  }
  return false;
}

class InputCaretController {
  private inputState: InputStateMode = "en";
  private lastNonCapsState: "en" | "zh" = "en";
  private caretMode: CaretMode = "insert";
  private composing = false;
  private nativeImeSupported = false;
  private nativeDebug: string | undefined = undefined;
  private listeners = new Set<CaretListener>();
  private mounted = false;

  private caretEl: HTMLDivElement | null = null;
  private mirrorEl: HTMLDivElement | null = null;
  private activeHost: HTMLElement | null = null;
  private lastTrackedHost: HTMLElement | null = null;
  private lastCaretPos: { left: number; top: number } | null = null;
  private movingTimer: number | null = null;
  private rafId = 0;
  private settleRafId = 0;
  private snapReleaseRafId = 0;
  private resizeObserver: ResizeObserver | null = null;
  private observedResizeEls = new Set<Element>();
  private lastImeQuery = -Infinity;
  private pollTimer: number | null = null;
  private imeSyncTimer: number | null = null;
  private imeQueryInFlight = false;

  public mount(): () => void {
    if (this.mounted) return () => {};
    this.mounted = true;

    this.applyDomAttrs();

    const caret = document.createElement("div");
    caret.className = "emde-smooth-caret";
    caret.setAttribute("data-testid", "smooth-caret");
    caret.setAttribute("aria-hidden", "true");
    document.body.appendChild(caret);
    this.caretEl = caret;

    // Test & debug bridge
    (
      window as unknown as {
        __EMDE_CARET__?: {
          setInputState: (s: InputStateMode) => void;
          setCaretMode: (m: CaretMode) => void;
          getState: () => CaretSnapshot;
          refresh: () => void;
        };
      }
    ).__EMDE_CARET__ = {
      setInputState: (s) => this.setInputState(s),
      setCaretMode: (m) => this.setCaretMode(m),
      getState: () => this.getSnapshot(),
      refresh: () => this.scheduleUpdate(false),
    };

    document.addEventListener("keydown", this.onKeyDown, true);
    document.addEventListener("keyup", this.onKeyUp, true);
    document.addEventListener("compositionstart", this.onCompositionStart, true);
    document.addEventListener("compositionupdate", this.onCompositionUpdate, true);
    document.addEventListener("compositionend", this.onCompositionEnd, true);
    document.addEventListener("beforeinput", this.onBeforeInput, true);
    document.addEventListener("input", this.onInput, true);
    document.addEventListener("selectionchange", this.onSelectionChange, true);
    document.addEventListener("focusin", this.onFocusIn, true);
    document.addEventListener("focusout", this.onFocusOut, true);
    document.addEventListener("mousedown", this.onPointer, true);
    document.addEventListener("mouseup", this.onPointer, true);
    document.addEventListener("scroll", this.onScroll, true);
    document.addEventListener("animationend", this.onLayoutMotionEnd, true);
    document.addEventListener("transitionend", this.onLayoutMotionEnd, true);
    window.addEventListener("resize", this.onScroll, { passive: true });
    window.addEventListener("focus", this.onWindowFocus);
    window.addEventListener("blur", this.onWindowBlur);

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.activeHost && this.activeHost.isConnected) {
          this.scheduleUpdate(true);
        }
      });
    }

    if (hasNativeIpc()) {
      void this.syncNativeIme();
      // Event-driven sync handles focus/key/composition edges immediately; slow fallback poll
      // catches external OS tray IME toggles without burning 100 Win32 IPCs/min while idle.
      this.pollTimer = window.setInterval(() => {
        if (document.visibilityState !== "visible" || !document.hasFocus()) return;
        const active = document.activeElement as HTMLElement | null;
        const isEditing = Boolean(
          this.activeHost ||
            (active &&
              (isTextInputEl(active) ||
                active.isContentEditable ||
                active.closest(".cm-editor")))
        );
        if (!isEditing) return;
        const now = performance.now();
        if (now - this.lastImeQuery >= 2400) {
          void this.syncNativeIme();
        }
      }, 2400);
    }

    return () => {
      this.unmount();
    };
  }

  private unmount() {
    if (!this.mounted) return;
    this.mounted = false;
    document.removeEventListener("keydown", this.onKeyDown, true);
    document.removeEventListener("keyup", this.onKeyUp, true);
    document.removeEventListener("compositionstart", this.onCompositionStart, true);
    document.removeEventListener("compositionupdate", this.onCompositionUpdate, true);
    document.removeEventListener("compositionend", this.onCompositionEnd, true);
    document.removeEventListener("beforeinput", this.onBeforeInput, true);
    document.removeEventListener("input", this.onInput, true);
    document.removeEventListener("selectionchange", this.onSelectionChange, true);
    document.removeEventListener("focusin", this.onFocusIn, true);
    document.removeEventListener("focusout", this.onFocusOut, true);
    document.removeEventListener("mousedown", this.onPointer, true);
    document.removeEventListener("mouseup", this.onPointer, true);
    document.removeEventListener("scroll", this.onScroll, true);
    document.removeEventListener("animationend", this.onLayoutMotionEnd, true);
    document.removeEventListener("transitionend", this.onLayoutMotionEnd, true);
    window.removeEventListener("resize", this.onScroll);
    window.removeEventListener("focus", this.onWindowFocus);
    window.removeEventListener("blur", this.onWindowBlur);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
      this.observedResizeEls.clear();
    }
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.imeSyncTimer !== null) {
      window.clearTimeout(this.imeSyncTimer);
      this.imeSyncTimer = null;
    }
    if (this.movingTimer !== null) {
      window.clearTimeout(this.movingTimer);
      this.movingTimer = null;
    }
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.settleRafId) {
      cancelAnimationFrame(this.settleRafId);
      this.settleRafId = 0;
    }
    if (this.snapReleaseRafId) {
      cancelAnimationFrame(this.snapReleaseRafId);
      this.snapReleaseRafId = 0;
    }
    delete (window as unknown as { __EMDE_CARET__?: unknown }).__EMDE_CARET__;
    this.clearActiveHost();
    this.caretEl?.remove();
    this.caretEl = null;
    this.mirrorEl?.remove();
    this.mirrorEl = null;
  }

  public getSnapshot(): CaretSnapshot {
    return {
      inputState: this.inputState,
      caretMode: this.caretMode,
      nativeDebug: this.nativeDebug,
    };
  }

  public subscribe(fn: CaretListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) fn(snap);
  }

  private applyDomAttrs() {
    document.documentElement.setAttribute("data-input-state", this.inputState);
    document.documentElement.setAttribute("data-caret-mode", this.caretMode);
  }

  public setInputState(next: InputStateMode) {
    if (next !== "caps") {
      this.lastNonCapsState = next;
    }
    if (this.inputState === next) return;
    this.inputState = next;
    this.applyDomAttrs();
    this.emit();
  }

  public setCaretMode(next: CaretMode) {
    if (this.caretMode === next) return;
    this.caretMode = next;
    this.applyDomAttrs();
    this.emit();
    this.scheduleUpdate(false);
  }

  public toggleCaretMode() {
    this.setCaretMode(this.caretMode === "insert" ? "overtype" : "insert");
  }

  private async syncNativeIme() {
    if (!hasNativeIpc() || this.imeQueryInFlight) return;
    this.lastImeQuery = performance.now();
    this.imeQueryInFlight = true;
    try {
      const st = await bridge.getInputMethodState();
      if (!st) return;
      this.nativeImeSupported = true;
      const nextDebug =
        st.hkl !== undefined
          ? `hkl=0x${st.hkl.toString(16)} open=${st.openStatus ?? 0} conv=0x${(
              st.convMode ?? 0
            ).toString(16)}`
          : undefined;
      const debugChanged = nextDebug !== this.nativeDebug;
      this.nativeDebug = nextDebug;
      const nextState: InputStateMode = this.composing && !st.capsLock ? "zh" : st.mode;
      if (nextState !== this.inputState) {
        this.setInputState(nextState);
      } else if (debugChanged) {
        this.emit();
      }
    } finally {
      this.imeQueryInFlight = false;
    }
  }

  private activeCmEditor: HTMLElement | null = null;

  private markTyping() {
    if (!this.caretEl) return;
    this.caretEl.classList.add("is-moving");
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const cmEl = activeEl?.closest<HTMLElement>(".cm-editor") ?? null;
    if (this.activeCmEditor && this.activeCmEditor !== cmEl) {
      this.activeCmEditor.classList.remove("emde-cm-caret-moving");
    }
    this.activeCmEditor = cmEl;
    cmEl?.classList.add("emde-cm-caret-moving");
    if (this.movingTimer !== null) window.clearTimeout(this.movingTimer);
    this.movingTimer = window.setTimeout(() => {
      this.movingTimer = null;
      this.caretEl?.classList.remove("is-moving");
      this.activeCmEditor?.classList.remove("emde-cm-caret-moving");
      this.activeCmEditor = null;
    }, 420);
  }

  private syncResizeTargets(host: HTMLElement | null) {
    if (!this.resizeObserver) return;
    const nextTargets = new Set<Element>();
    if (host) {
      nextTargets.add(host);
      const scroller = host.closest(".emde-document-scroll");
      if (scroller) nextTargets.add(scroller);
      const pane = host.closest(".emde-editor-pane");
      if (pane) nextTargets.add(pane);
    }
    let changed = nextTargets.size !== this.observedResizeEls.size;
    if (!changed) {
      for (const el of nextTargets) {
        if (!this.observedResizeEls.has(el)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
    this.resizeObserver.disconnect();
    this.observedResizeEls.clear();
    for (const el of nextTargets) {
      this.resizeObserver.observe(el);
      this.observedResizeEls.add(el);
    }
  }

  private clearActiveHost() {
    if (this.activeHost) {
      this.activeHost.classList.remove("emde-smooth-caret-active");
      this.activeHost = null;
    }
    this.syncResizeTargets(null);
  }

  public hide() {
    this.hideCaret();
  }

  private scheduleSnapRelease() {
    if (this.snapReleaseRafId) {
      cancelAnimationFrame(this.snapReleaseRafId);
    }
    this.snapReleaseRafId = requestAnimationFrame(() => {
      this.snapReleaseRafId = 0;
      this.caretEl?.classList.remove("is-snapping");
    });
  }

  public syncNow(snap = true) {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (snap && this.caretEl) {
      this.caretEl.classList.add("is-snapping");
    }
    this.updateCaretPosition();
    if (snap && this.caretEl) {
      this.scheduleSnapRelease();
    }
  }

  private hideCaret() {
    this.clearActiveHost();
    this.lastTrackedHost = null;
    this.lastCaretPos = null;
    if (this.settleRafId) {
      cancelAnimationFrame(this.settleRafId);
      this.settleRafId = 0;
    }
    if (this.snapReleaseRafId) {
      cancelAnimationFrame(this.snapReleaseRafId);
      this.snapReleaseRafId = 0;
    }
    if (this.movingTimer !== null) {
      window.clearTimeout(this.movingTimer);
      this.movingTimer = null;
    }
    this.activeCmEditor?.classList.remove("emde-cm-caret-moving");
    this.activeCmEditor = null;
    if (this.caretEl) {
      this.caretEl.classList.remove("is-visible", "is-moving");
    }
  }

  private onWindowFocus = () => {
    void this.syncNativeIme();
    this.scheduleUpdate(true);
  };

  private onWindowBlur = () => {
    this.hideCaret();
  };

  private onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Insert" && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !ev.shiftKey) {
      this.toggleCaretMode();
      return;
    }

    const caps = ev.getModifierState?.("CapsLock") ?? false;
    if (ev.key === "CapsLock") {
      this.setInputState(caps ? "caps" : this.composing ? "zh" : this.lastNonCapsState);
    } else if (caps) {
      this.setInputState("caps");
    } else if (this.inputState === "caps") {
      this.setInputState(this.composing ? "zh" : this.lastNonCapsState);
    } else if (ev.key === "Process" || ev.isComposing) {
      this.setInputState("zh");
    } else if (
      !this.nativeImeSupported &&
      !this.composing &&
      ev.key.length === 1 &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey
    ) {
      if (CJK_RE.test(ev.key)) {
        this.setInputState("zh");
      } else if (/^[!-~]$/.test(ev.key)) {
        this.setInputState("en");
      }
    }

    // Overtype mode for native `<textarea>` / `<input>` (replaces char ahead on single printable key)
    if (
      this.caretMode === "overtype" &&
      !this.composing &&
      !ev.isComposing &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey &&
      ev.key.length === 1
    ) {
      const target = ev.target as Element | null;
      if (isTextInputEl(target) && !target.readOnly && !target.disabled) {
        const s = target.selectionStart;
        const e = target.selectionEnd;
        if (s !== null && e !== null && s === e && s < target.value.length) {
          const nextCh = target.value[s];
          if (nextCh !== "\n" && nextCh !== "\r") {
            target.setSelectionRange(s, s + 1);
          }
        }
      }
    }

    this.markTyping();
    this.scheduleUpdate(false);
  };

  private onKeyUp = (ev: KeyboardEvent) => {
    const caps = ev.getModifierState?.("CapsLock") ?? false;
    if (caps) {
      this.setInputState("caps");
    } else if (this.inputState === "caps") {
      this.setInputState(this.composing ? "zh" : this.lastNonCapsState);
    }

    if (
      hasNativeIpc() &&
      ["Shift", "CapsLock", "Control", "Meta", "Alt", "Process"].includes(ev.key)
    ) {
      this.scheduleNativeImeSync(45);
    }

    this.scheduleUpdate(false);
  };

  private scheduleNativeImeSync(delayMs: number) {
    if (!this.mounted) return;
    if (this.imeSyncTimer !== null) {
      window.clearTimeout(this.imeSyncTimer);
    }
    this.imeSyncTimer = window.setTimeout(() => {
      this.imeSyncTimer = null;
      if (this.mounted) void this.syncNativeIme();
    }, delayMs);
  }

  private onCompositionStart = () => {
    this.composing = true;
    if (this.inputState !== "caps") {
      this.setInputState("zh");
    }
    this.markTyping();
    this.scheduleUpdate(false);
  };

  private onCompositionUpdate = () => {
    this.composing = true;
    if (this.inputState !== "caps") {
      this.setInputState("zh");
    }
    this.markTyping();
    this.scheduleUpdate(false);
  };

  private onCompositionEnd = (ev: CompositionEvent) => {
    this.composing = false;
    if (ev.data && CJK_RE.test(ev.data) && this.inputState !== "caps") {
      this.setInputState("zh");
    }
    if (hasNativeIpc()) {
      this.scheduleNativeImeSync(30);
    }
    this.markTyping();
    this.scheduleUpdate(false);
  };

  private onBeforeInput = (ev: InputEvent) => {
    if (
      this.caretMode === "overtype" &&
      !this.composing &&
      ev.inputType === "insertText" &&
      ev.data &&
      ev.data.length === 1
    ) {
      const target = ev.target as HTMLElement | null;
      const pm = target?.closest(".ProseMirror");
      if (pm && !target?.closest(".cm-editor")) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
          const r = sel.getRangeAt(0);
          if (r.startContainer.nodeType === Node.TEXT_NODE) {
            const txt = r.startContainer.textContent || "";
            if (r.startOffset < txt.length && txt[r.startOffset] !== "\n") {
              const nextR = document.createRange();
              nextR.setStart(r.startContainer, r.startOffset);
              nextR.setEnd(r.startContainer, r.startOffset + 1);
              sel.removeAllRanges();
              sel.addRange(nextR);
            }
          }
        }
      }
    }
  };

  private onInput = (ev: Event) => {
    const ie = ev as InputEvent;
    if (ie.data && CJK_RE.test(ie.data) && this.inputState !== "caps") {
      this.setInputState("zh");
    }
    this.markTyping();
    this.scheduleUpdate(false);
  };

  private onSelectionChange = () => {
    this.scheduleUpdate(false);
  };

  private onFocusIn = (ev: FocusEvent) => {
    if (hasNativeIpc()) void this.syncNativeIme();
    const target = ev.target as HTMLElement | null;
    if (!target || target.closest(".cm-editor") || (!isTextInputEl(target) && !target.closest(".ProseMirror"))) {
      this.hideCaret();
      return;
    }
    this.markTyping();
    this.scheduleUpdate(true);
    this.scheduleSettledSnap();
  };

  private onFocusOut = () => {
    this.hideCaret();
    this.scheduleUpdate(true);
  };

  private onPointer = (ev: MouseEvent) => {
    const caps = ev.getModifierState?.("CapsLock") ?? false;
    if (caps) this.setInputState("caps");
    else if (this.inputState === "caps") this.setInputState(this.composing ? "zh" : this.lastNonCapsState);

    const target = ev.target as HTMLElement | null;
    const active = document.activeElement as HTMLElement | null;
    const inTrackableSurface = Boolean(
      target &&
        !target.closest(".cm-editor") &&
        (isTextInputEl(target) || target.closest(".ProseMirror"))
    );
    if (!inTrackableSurface) {
      if (ev.type === "mouseup" && isTextInputEl(active)) {
        this.scheduleUpdate(true);
        return;
      }
      this.hideCaret();
      return;
    }
    this.markTyping();
    // Snap cleanly on pointer jumps & re-verify 1 frame later in case React layout commits (inspector/frontmatter/bar)
    this.scheduleUpdate(true);
    this.scheduleSettledSnap();
  };

  private onLayoutMotionEnd = (event: Event) => {
    const host = this.activeHost;
    if (!host || !host.isConnected) return;
    const target = event.target as Node | null;
    if (target && (target === host || target.contains(host))) {
      this.scheduleUpdate(true);
    }
  };

  private onScroll = (event: Event) => {
    if (event.type === "scroll") {
      const host =
        this.activeHost ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      if (!host || host === document.body || host.closest(".cm-editor")) return;
      const target = event.target;
      // Ignore scroll events from unrelated containers (sidebar, inspector, nested viewers)
      if (
        target instanceof Node &&
        target !== document &&
        target !== host &&
        !target.contains(host)
      ) {
        return;
      }
    }
    this.scheduleUpdate(true);
  };

  private scheduleSettledSnap() {
    if (this.settleRafId) cancelAnimationFrame(this.settleRafId);
    this.settleRafId = requestAnimationFrame(() => {
      this.settleRafId = 0;
      if (this.activeHost && this.activeHost.isConnected) {
        this.scheduleUpdate(true);
      }
    });
  }

  private scheduleUpdate(snap: boolean) {
    if (snap && this.caretEl) {
      this.caretEl.classList.add("is-snapping");
    }
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      this.updateCaretPosition();
      if (this.caretEl?.classList.contains("is-snapping")) {
        this.scheduleSnapRelease();
      }
    });
  }

  private getOrCreateMirror(): HTMLDivElement {
    if (!this.mirrorEl) {
      const div = document.createElement("div");
      div.style.position = "fixed";
      div.style.top = "-9999px";
      div.style.left = "-9999px";
      div.style.visibility = "hidden";
      div.style.pointerEvents = "none";
      div.style.whiteSpace = "pre-wrap";
      div.style.wordWrap = "break-word";
      document.body.appendChild(div);
      this.mirrorEl = div;
    }
    return this.mirrorEl;
  }

  private measureTextInputCaret(
    el: HTMLInputElement | HTMLTextAreaElement
  ): { left: number; top: number; height: number; charWidth: number } | null {
    const start = el.selectionStart;
    const end = el.selectionEnd;
    if (start === null || end === null || start !== end) return null;

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    // Use unscaled layout width (`clientWidth + borders` to exclude any vertical scrollbar) for
    // mirror wrapping so CSS entry transforms or scrollbars NEVER wrap text onto a phantom line.
    const cs = getComputedStyle(el);
    const borderX =
      (Number.parseFloat(cs.borderLeftWidth) || 0) +
      (Number.parseFloat(cs.borderRightWidth) || 0);
    const layoutW = (el.clientWidth > 0 ? el.clientWidth + borderX : el.offsetWidth) || rect.width;
    const outerLayoutW = el.offsetWidth || rect.width;
    const layoutH = el.offsetHeight || rect.height;
    const scaleX = outerLayoutW > 0 ? rect.width / outerLayoutW : 1;
    const scaleY = layoutH > 0 ? rect.height / layoutH : 1;

    const mirror = this.getOrCreateMirror();
    // CSS ignores `border*Width` unless `borderStyle` is non-none; without this the mirror loses
    // `borderLeftWidth` and shifts single-line `<input>` carets left by the border thickness.
    mirror.style.borderStyle = "solid";
    for (const prop of MIRROR_STYLE_PROPS) {
      (mirror.style as unknown as Record<string, string>)[prop as string] = cs[prop] as string;
    }
    const isInput = el.tagName === "INPUT";
    mirror.style.whiteSpace = isInput ? "pre" : "pre-wrap";
    mirror.style.overflowWrap = isInput ? "normal" : "break-word";
    mirror.style.wordBreak = cs.wordBreak;
    mirror.style.overflowX = "hidden";
    mirror.style.overflowY = "hidden";
    mirror.style.width = `${layoutW}px`;

    const before = el.value.slice(0, start);
    const afterChar = el.value[start] && el.value[start] !== "\n" ? el.value[start] : "\u200b";

    mirror.textContent = before;
    const marker = document.createElement("span");
    marker.textContent = afterChar;
    mirror.appendChild(marker);

    const mirrorRect = mirror.getBoundingClientRect();
    const markerRect = marker.getBoundingClientRect();

    const fontSize = Number.parseFloat(cs.fontSize) || 14;
    const rawLineH = Number.parseFloat(cs.lineHeight);
    const height = (Number.isFinite(rawLineH)
      ? Math.max(fontSize * 1.12, Math.min(rawLineH, fontSize * 1.45))
      : fontSize * 1.25) * scaleY;

    const relLeft = (markerRect.left - mirrorRect.left - el.scrollLeft) * scaleX;
    const left = rect.left + relLeft;

    let top: number;
    if (isInput) {
      // Chromium vertically centers single-line `<input>` text inside its content box regardless
      // of `paddingTop`, whereas a `<div>` mirror places text flush at `borderTop + paddingTop`.
      const contentTop =
        (Number.parseFloat(cs.borderTopWidth) || 0) + (Number.parseFloat(cs.paddingTop) || 0);
      const contentBottom =
        (Number.parseFloat(cs.borderBottomWidth) || 0) + (Number.parseFloat(cs.paddingBottom) || 0);
      const innerH = Math.max(0, layoutH - contentTop - contentBottom);
      const caretUnscaledH = scaleY > 0 ? height / scaleY : height;
      top = rect.top + (contentTop + Math.max(0, (innerH - caretUnscaledH) / 2)) * scaleY;
    } else {
      const relTop = (markerRect.top - mirrorRect.top - el.scrollTop) * scaleY;
      top = rect.top + relTop + Math.max(0, (markerRect.height * scaleY - height) / 2);
    }

    // Ensure caret stays strictly inside visible input bounds
    if (
      left < rect.left - 2 ||
      left > rect.right + 2 ||
      top + height < rect.top - 2 ||
      top > rect.bottom + 2
    ) {
      return null;
    }

    const measuredCharW = markerRect.width > 3 && markerRect.width < 24 ? markerRect.width : fontSize * 0.62;
    return { left, top, height, charWidth: measuredCharW };
  }

  private measureProseMirrorCaret(
    pm: HTMLElement
  ): { left: number; top: number; height: number; charWidth: number } | null {
    if (pm.dataset.hasChipSelected === "1") return null;

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
    if (!sel.anchorNode || !pm.contains(sel.anchorNode)) return null;

    // Never draw over embedded CodeMirror or contenteditable=false islands
    const anchorEl =
      sel.anchorNode instanceof HTMLElement ? sel.anchorNode : sel.anchorNode.parentElement;
    if (anchorEl?.closest(".cm-editor, [contenteditable='false']")) return null;

    const range = sel.getRangeAt(0).cloneRange();
    range.collapse(true);
    const rects = range.getClientRects();
    let r = rects.length > 0 ? rects[0] : range.getBoundingClientRect();

    // Cross-validate against adjacent glyph bounds inside TEXT_NODE so Chromium's collapsed-range
    // line-box quirks in blockquotes or mixed CJK/Latin spans never push the caret off-baseline.
    let glyphTop: number | null = null;
    let glyphHeight: number | null = null;
    if (sel.anchorNode.nodeType === Node.TEXT_NODE) {
      const txt = sel.anchorNode.textContent || "";
      const off = sel.anchorOffset;
      const measureChar = (a: number, b: number): DOMRect | null => {
        if (a < 0 || b > txt.length || a >= b) return null;
        const ch = txt[a];
        if (!ch || ch === "\n" || ch === "\r") return null;
        const cr = document.createRange();
        cr.setStart(sel.anchorNode!, a);
        cr.setEnd(sel.anchorNode!, b);
        const list = cr.getClientRects();
        const rect = list.length > 0 ? list[0] : cr.getBoundingClientRect();
        return rect && rect.height > 0 && rect.width > 0 ? rect : null;
      };
      const afterRect = measureChar(off, off + 1);
      const beforeRect = measureChar(off - 1, off);
      const hasValidR = Boolean(r && r.height > 0);
      if (hasValidR) {
        // Pick the neighbor strictly on the same horizontal edge & line as the collapsed caret
        const matchAfter =
          afterRect &&
          Math.abs(afterRect.left - r.left) <= 3 &&
          Math.abs(afterRect.top - r.top) <= afterRect.height * 0.9;
        const matchBefore =
          beforeRect &&
          Math.abs(beforeRect.right - r.left) <= 3 &&
          Math.abs(beforeRect.top - r.top) <= beforeRect.height * 0.9;
        const picked = matchAfter ? afterRect : matchBefore ? beforeRect : null;
        if (picked) {
          glyphTop = picked.top;
          glyphHeight = picked.height;
        }
      } else if (afterRect) {
        r = new DOMRect(afterRect.left, afterRect.top, 0, afterRect.height);
        glyphTop = afterRect.top;
        glyphHeight = afterRect.height;
      } else if (beforeRect) {
        r = new DOMRect(beforeRect.right, beforeRect.top, 0, beforeRect.height);
        glyphTop = beforeRect.top;
        glyphHeight = beforeRect.height;
      }
    }

    // Chromium returns an empty DOMRectList when a collapsed selection sits directly inside an
    // Element container (e.g. `<p>hello<br>|<br class="ProseMirror-trailingBreak"></p>` right after
    // `Shift+Enter`, or an empty paragraph `<p>|<br></p>`). Measure the adjacent child boundary so
    // the smooth caret lands on the true target line instead of snapping to the paragraph top-left.
    if (sel.anchorNode.nodeType === Node.ELEMENT_NODE) {
      const container = sel.anchorNode as Element;
      const offset = sel.anchorOffset;
      const prevChild = offset > 0 ? container.childNodes[offset - 1] : null;
      const nextChild = container.childNodes[offset] ?? null;
      const isEmptyRect = !r || (r.width === 0 && r.height === 0);
      const afterHardBreak = prevChild?.nodeType === Node.ELEMENT_NODE && (prevChild as Element).tagName === "BR";

      const measureNextBoundary = (): DOMRect | null => {
        if (!nextChild) return null;
        if (nextChild.nodeType === Node.TEXT_NODE) {
          const txt = nextChild.textContent || "";
          if (txt.length > 0) {
            const nr = document.createRange();
            nr.setStart(nextChild, 0);
            nr.setEnd(nextChild, 1);
            const list = nr.getClientRects();
            const nrRect = list.length > 0 ? list[0] : nr.getBoundingClientRect();
            if (nrRect && nrRect.height > 0) {
              return new DOMRect(nrRect.left, nrRect.top, 0, nrRect.height);
            }
          }
          return null;
        }
        if (nextChild.nodeType === Node.ELEMENT_NODE) {
          const el = nextChild as Element;
          const list = el.getClientRects();
          const elBox = list.length > 0 ? list[0] : el.getBoundingClientRect();
          if (elBox && elBox.height > 0) {
            return new DOMRect(elBox.left, elBox.top, 0, elBox.height);
          }
        }
        return null;
      };

      const nextBoundary = isEmptyRect || afterHardBreak ? measureNextBoundary() : null;
      if (nextBoundary && (isEmptyRect || nextBoundary.top > r.top + 4)) {
        r = nextBoundary;
        glyphTop = nextBoundary.top;
        glyphHeight = nextBoundary.height;
      } else if (isEmptyRect && prevChild) {
        if (afterHardBreak) {
          const prevBox = (prevChild as Element).getBoundingClientRect();
          const containerBox = container.getBoundingClientRect();
          const containerCs = getComputedStyle(container);
          const padL = Number.parseFloat(containerCs.paddingLeft) || 0;
          const fs = Number.parseFloat(containerCs.fontSize) || 16;
          const rawLh = Number.parseFloat(containerCs.lineHeight);
          const lineStep = Number.isFinite(rawLh) && rawLh > 0 ? rawLh : fs * 1.4;
          if (prevBox.height > 0) {
            r = new DOMRect(containerBox.left + padL, prevBox.top + lineStep, 0, prevBox.height);
            glyphTop = r.top;
            glyphHeight = r.height;
          }
        } else if (prevChild.nodeType === Node.TEXT_NODE) {
          const txt = prevChild.textContent || "";
          if (txt.length > 0) {
            const pr = document.createRange();
            pr.setStart(prevChild, txt.length - 1);
            pr.setEnd(prevChild, txt.length);
            const list = pr.getClientRects();
            const prRect = list.length > 0 ? list[list.length - 1] : pr.getBoundingClientRect();
            if (prRect && prRect.height > 0) {
              r = new DOMRect(prRect.right, prRect.top, 0, prRect.height);
              glyphTop = prRect.top;
              glyphHeight = prRect.height;
            }
          }
        } else if (prevChild.nodeType === Node.ELEMENT_NODE) {
          const list = (prevChild as Element).getClientRects();
          const prRect = list.length > 0 ? list[list.length - 1] : (prevChild as Element).getBoundingClientRect();
          if (prRect && prRect.height > 0) {
            r = new DOMRect(prRect.right, prRect.top, 0, prRect.height);
            glyphTop = prRect.top;
            glyphHeight = prRect.height;
          }
        }
      }
    }

    if ((!r || (r.width === 0 && r.height === 0)) && anchorEl) {
      const elRect = anchorEl.getBoundingClientRect();
      const cs = getComputedStyle(anchorEl);
      const padL = Number.parseFloat(cs.paddingLeft) || 0;
      const padT = Number.parseFloat(cs.paddingTop) || 0;
      const fs = Number.parseFloat(cs.fontSize) || 16;
      r = new DOMRect(elRect.left + padL, elRect.top + padT, 0, fs * 1.25);
    }
    if (!r || r.height <= 0) return null;

    // Clip against scroll container
    const scroller = pm.closest(".emde-document-scroll");
    if (scroller) {
      const sr = scroller.getBoundingClientRect();
      if (r.bottom < sr.top || r.top > sr.bottom) return null;
    }

    const cs = anchorEl ? getComputedStyle(anchorEl) : getComputedStyle(pm);
    const fs = Number.parseFloat(cs.fontSize) || 16;
    const baseTop = glyphTop ?? r.top;
    const baseH = glyphHeight ?? r.height;
    const height = Math.max(fs * 1.08, Math.min(baseH, fs * 1.38));
    const top = baseTop + (baseH - height) / 2;

    let charWidth = fs * 0.6;
    if (
      this.caretMode === "overtype" &&
      sel.anchorNode.nodeType === Node.TEXT_NODE &&
      sel.anchorOffset < (sel.anchorNode.textContent?.length ?? 0)
    ) {
      const nextChar = sel.anchorNode.textContent?.[sel.anchorOffset] ?? "";
      if (nextChar && nextChar !== "\n") {
        const chRange = document.createRange();
        chRange.setStart(sel.anchorNode, sel.anchorOffset);
        chRange.setEnd(sel.anchorNode, sel.anchorOffset + 1);
        const chRect = chRange.getBoundingClientRect();
        if (chRect.width >= 4 && chRect.width <= 32) {
          charWidth = chRect.width;
        }
      }
    }

    return { left: r.left, top, height, charWidth };
  }

  private updateCaretPosition() {
    const caret = this.caretEl;
    if (!caret) return;

    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body || !active.isConnected) {
      this.hideCaret();
      return;
    }

    // CodeMirror 6 renders its own smooth GPU-styled `.cm-cursor` inside `.cm-scroller`
    if (active.closest(".cm-editor")) {
      this.hideCaret();
      return;
    }

    let measured: { left: number; top: number; height: number; charWidth: number } | null = null;
    let host: HTMLElement | null = null;

    if (isTextInputEl(active)) {
      host = active;
      measured = this.measureTextInputCaret(active);
    } else if (active.classList.contains("ProseMirror") || active.closest(".ProseMirror")) {
      const pm = active.classList.contains("ProseMirror")
        ? active
        : (active.closest(".ProseMirror") as HTMLElement);
      host = pm;
      measured = this.measureProseMirrorCaret(pm);
    }

    if (!measured || !host) {
      this.hideCaret();
      return;
    }

    const bigJump =
      this.lastCaretPos !== null &&
      (Math.abs(measured.top - this.lastCaretPos.top) > 36 ||
        Math.abs(measured.left - this.lastCaretPos.left) > 220);
    if (this.lastTrackedHost !== host || bigJump) {
      caret.classList.add("is-snapping");
      this.lastTrackedHost = host;
    }

    if (this.activeHost !== host) {
      this.clearActiveHost();
      this.activeHost = host;
      host.classList.add("emde-smooth-caret-active");
    }
    this.syncResizeTargets(host);

    const width = this.caretMode === "overtype" ? Math.max(8, Math.round(measured.charWidth)) : 2.2;
    const nextLeft = Math.round(measured.left);
    const nextTop = Math.round(measured.top);
    caret.style.transform = `translate3d(${nextLeft}px, ${nextTop}px, 0)`;
    caret.style.height = `${Math.round(measured.height)}px`;
    caret.style.width = `${width}px`;
    caret.classList.add("is-visible");
    this.lastCaretPos = { left: nextLeft, top: nextTop };
    if (bigJump) {
      this.scheduleSnapRelease();
    }
  }
}

export const inputCaretController = new InputCaretController();
