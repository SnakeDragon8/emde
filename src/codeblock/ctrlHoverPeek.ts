import type { AbiSpec, SymbolPeekInfo } from "@/types/emde";
import {
  collectCodeScopes,
  syntaxKindToClass,
  tokenizeCodeLine,
  type CodeScopeHints,
} from "@/utils/syntaxHighlight";
import { isAsmPath, isLinkerPath } from "@/utils/asmLdShared";
import { canShowPeek, onDismissPeek } from "@/utils/overlayBus";
import {
  populateFormattedValue,
  resolvePeekRadices,
  type RadixKind,
} from "./engineeringDashboard";

export interface CtrlPeekAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface CtrlPeekRequest {
  cacheKey: string;
  anchorRect: CtrlPeekAnchorRect;
  fetchPeek: () => Promise<SymbolPeekInfo | null>;
}

const COLD_SETTLE_MS = 105;
const WARM_FOLLOW_MS = 35;
const GLIDE_HIDE_GRACE_MS = 65;
const MAX_CACHE_ENTRIES = 128;
const DOUBLE_TAP_CTRL_WINDOW_MS = 380;
const MAX_CTRL_TAP_HOLD_MS = 300;
const CTRL_UNLOCK_COOLDOWN_MS = 420;

let activeAbi: AbiSpec = { pointerBits: 32, endian: "little", pack: null };
let activeAbiKey = "32:little:0";

const peekCache = new Map<string, SymbolPeekInfo | null>();

let cardEl: HTMLDivElement | null = null;
let pendingTimer: number | null = null;
let graceHideTimer: number | null = null;
let requestSeq = 0;
let activeCacheKey: string | null = null;
let pendingCacheKey: string | null = null;
let pendingAnchorRect: CtrlPeekAnchorRect | null = null;
let lastPointerCoords: { x: number; y: number } | null = null;
let globalListenersAttached = false;
let frozenOnBlur = false;
let screenshotHoldUntil = 0;
let ctrlLocked = false;
let ctrlTapDownAt = 0;
let ctrlTapSoiled = false;
let lastCleanCtrlTapAt = 0;
let ctrlUnlockCooldownUntil = 0;
const ctrlHoverResetListeners = new Set<() => void>();
const ctrlLockListeners = new Set<(locked: boolean) => void>();

function notifyCtrlLockChanged(locked: boolean): void {
  for (const fn of ctrlLockListeners) {
    try {
      fn(locked);
    } catch {
      // ignore subscriber errors
    }
  }
}

export function isCtrlLocked(): boolean {
  return ctrlLocked;
}

/**
 * Single source of truth for whether Ctrl-navigation (hover peek / click jump / bit dashboard)
 * is active — true when physical Ctrl/Meta is held OR Sticky Ctrl mode (double-tap Ctrl) is locked.
 */
export function isCtrlNavActive(ev?: { ctrlKey?: boolean; metaKey?: boolean } | null): boolean {
  return ctrlLocked || Boolean(ev && (ev.ctrlKey || ev.metaKey));
}

export function setCtrlLocked(next: boolean): void {
  if (ctrlLocked === next) return;
  ctrlLocked = next;
  syncCtrlPressedClass(next);
  if (!next) {
    frozenOnBlur = false;
    screenshotHoldUntil = 0;
    hideCtrlHoverPeek();
    notifyCtrlHoverReset();
  }
  notifyCtrlLockChanged(next);
}

export function subscribeCtrlLock(listener: (locked: boolean) => void): () => void {
  ctrlLockListeners.add(listener);
  return () => {
    ctrlLockListeners.delete(listener);
  };
}

/** Reset internal double-tap timing state (primarily for deterministic unit tests). */
export function resetCtrlLockStateForTest(): void {
  ctrlLocked = false;
  ctrlTapDownAt = 0;
  ctrlTapSoiled = false;
  lastCleanCtrlTapAt = 0;
  ctrlUnlockCooldownUntil = 0;
  syncCtrlPressedClass(false);
}

/**
 * Pure state-machine step for clean double-tap Ctrl detection, called from global capture listeners
 * and unit-tested directly against chords (`Ctrl+C`/`Ctrl+V`), long holds, clicks, and unlock taps.
 */
export function recordCtrlTapKeyDown(opts: {
  key: string;
  repeat?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  now?: number;
  allowLock?: boolean;
}): void {
  const now = opts.now ?? Date.now();
  if (opts.key === "Control") {
    if (opts.repeat || opts.altKey || opts.shiftKey || opts.metaKey) {
      ctrlTapSoiled = true;
      ctrlTapDownAt = 0;
    } else {
      ctrlTapDownAt = now;
      ctrlTapSoiled = false;
    }
    return;
  }
  ctrlTapSoiled = true;
  ctrlTapDownAt = 0;
  lastCleanCtrlTapAt = 0;
  if (opts.key === "Escape" && ctrlLocked && (opts.allowLock ?? canShowPeek())) {
    ctrlUnlockCooldownUntil = now + CTRL_UNLOCK_COOLDOWN_MS;
    setCtrlLocked(false);
  }
}

export function soilCtrlTap(): void {
  ctrlTapSoiled = true;
  ctrlTapDownAt = 0;
  lastCleanCtrlTapAt = 0;
}

export function recordCtrlTapKeyUp(opts: {
  key: string;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  now?: number;
  allowLock?: boolean;
}): "locked" | "unlocked" | "none" {
  if (opts.key !== "Control") return "none";
  const now = opts.now ?? Date.now();
  const isCleanTap =
    !ctrlTapSoiled &&
    ctrlTapDownAt > 0 &&
    now - ctrlTapDownAt <= MAX_CTRL_TAP_HOLD_MS &&
    !opts.altKey &&
    !opts.shiftKey &&
    !opts.metaKey;
  ctrlTapDownAt = 0;
  ctrlTapSoiled = false;

  if (!isCleanTap) {
    lastCleanCtrlTapAt = 0;
    return "none";
  }

  if (ctrlLocked) {
    lastCleanCtrlTapAt = 0;
    ctrlUnlockCooldownUntil = now + CTRL_UNLOCK_COOLDOWN_MS;
    setCtrlLocked(false);
    return "unlocked";
  }

  if (now < ctrlUnlockCooldownUntil) {
    return "none";
  }

  if (lastCleanCtrlTapAt > 0 && now - lastCleanCtrlTapAt <= DOUBLE_TAP_CTRL_WINDOW_MS) {
    lastCleanCtrlTapAt = 0;
    if (opts.allowLock ?? canShowPeek()) {
      setCtrlLocked(true);
      return "locked";
    }
    return "none";
  }

  lastCleanCtrlTapAt = now;
  return "none";
}

function notifyCtrlHoverReset(): void {
  for (const fn of ctrlHoverResetListeners) {
    try {
      fn();
    } catch {
      // ignore surface cleanup failure
    }
  }
}

export function subscribeCtrlHoverReset(listener: () => void): () => void {
  ctrlHoverResetListeners.add(listener);
  return () => {
    ctrlHoverResetListeners.delete(listener);
  };
}

function isBareSnipasteF1(ev: KeyboardEvent): boolean {
  return ev.key === "F1" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey;
}

function isScreenshotPreservingKey(ev: KeyboardEvent): boolean {
  if (
    ev.key === "Control" ||
    ev.key === "Meta" ||
    ev.key === "Alt" ||
    ev.key === "AltGraph" ||
    ev.key === "Shift" ||
    ev.key === "PrintScreen" ||
    ev.key === "Snapshot" ||
    isBareSnipasteF1(ev)
  ) {
    return true;
  }
  // Common screenshot global chords (QQ Ctrl+Alt+A, WeChat Alt+A, Win+Shift+S, etc.)
  if (ev.ctrlKey && ev.altKey) return true;
  if (ev.metaKey && ev.shiftKey) return true;
  return false;
}

export function shouldPreserveCtrlHoverOnLeave(ev?: MouseEvent): boolean {
  if (typeof document !== "undefined" && !document.hasFocus()) return true;
  if (ev && ev.ctrlKey && ev.altKey) return true;
  if (Date.now() < screenshotHoldUntil) return true;
  return false;
}

export function shouldPreserveCtrlHoverOnKeyRelease(ev: KeyboardEvent): boolean {
  if (ctrlLocked) return true;
  if (typeof document !== "undefined" && !document.hasFocus()) return true;
  if (ev.altKey) return true;
  if (Date.now() < screenshotHoldUntil) return true;
  return false;
}

function formatAbiKey(abi: AbiSpec): string {
  return `${abi.pointerBits}:${abi.endian}:${abi.pack ?? 0}`;
}

export function setCtrlPeekActiveAbi(abi: AbiSpec): void {
  const nextKey = formatAbiKey(abi);
  activeAbi = abi;
  if (nextKey !== activeAbiKey) {
    activeAbiKey = nextKey;
    clearCtrlPeekCache();
  }
}

export function getCtrlPeekActiveAbi(): AbiSpec {
  return activeAbi;
}

export let peekGeneration = 0;

export function clearCtrlPeekCache(): void {
  ++peekGeneration;
  hideCtrlHoverPeek();
  peekCache.clear();
}

/** Invalidates cached peek entries without dismissing an active hover card (safe during edits). */
export function invalidateCtrlPeekCache(): void {
  ++peekGeneration;
  peekCache.clear();
}

export function getLastCtrlPointerCoords(): { x: number; y: number } | null {
  return lastPointerCoords;
}

export function syncCtrlPressedClass(pressed: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("emde-ctrl-pressed", pressed || ctrlLocked);
  document.documentElement.classList.toggle("emde-ctrl-locked", ctrlLocked);
}

/**
 * Mounts lightweight global pointer & modifier tracking once (safe to call repeatedly).
 * Ensures BOTH operation orders work instantaneously AND stays screenshot-compatible
 * (`Ctrl+Alt+A` QQ screenshot, `Win+Shift+S`, `F1` Snipaste, `PrintScreen`):
 *  - Hover symbol first -> press Ctrl (even right after scrolling via `lastPointerCoords`)
 *  - Hold Ctrl first (even for >500ms with Windows key-repeat!) -> move mouse onto/across symbols
 *  - Press screenshot hotkey / lose window focus to capture overlay -> freezes peek card & underline
 *    until focus or non-Ctrl interaction returns to EMDE.
 */
export function ensureCtrlHoverGlobalTracking(): void {
  if (globalListenersAttached || typeof window === "undefined") return;
  globalListenersAttached = true;
  onDismissPeek(hideCtrlHoverPeek);

  window.addEventListener(
    "mousemove",
    (ev: MouseEvent) => {
      lastPointerCoords = { x: ev.clientX, y: ev.clientY };
      if (!document.hasFocus()) return;
      if (isCtrlNavActive(ev)) {
        frozenOnBlur = false;
        syncCtrlPressedClass(true);
      } else if (Date.now() < screenshotHoldUntil) {
        return;
      } else {
        if (frozenOnBlur) {
          frozenOnBlur = false;
          hideCtrlHoverPeek();
          notifyCtrlHoverReset();
        }
        syncCtrlPressedClass(false);
      }
    },
    { capture: true, passive: true }
  );

  // Sync pressed class in capture phase; detect clean double-tap Ctrl for sticky exploration mode;
  // preserve card on modifier / screenshot chords, dismiss on regular typing or shortcuts.
  window.addEventListener(
    "keydown",
    (ev: KeyboardEvent) => {
      recordCtrlTapKeyDown({
        key: ev.key,
        repeat: ev.repeat,
        altKey: ev.altKey,
        shiftKey: ev.shiftKey,
        metaKey: ev.metaKey,
      });
      if (ev.key === "Control" || ev.key === "Meta") {
        frozenOnBlur = false;
        syncCtrlPressedClass(true);
        return;
      }
      if (isScreenshotPreservingKey(ev)) {
        const isTriggerKey =
          ev.key === "PrintScreen" ||
          ev.key === "Snapshot" ||
          isBareSnipasteF1(ev) ||
          (ev.ctrlKey && ev.altKey && ev.key !== "Alt" && ev.key !== "Control") ||
          (ev.metaKey && ev.shiftKey && ev.key !== "Meta" && ev.key !== "Shift");
        if (isTriggerKey) {
          screenshotHoldUntil = Date.now() + 1800;
          frozenOnBlur = true;
        }
        return;
      }
      frozenOnBlur = false;
      screenshotHoldUntil = 0;
      hideCtrlHoverPeek();
    },
    true
  );

  // Instant dismiss the moment Ctrl/Meta is released during normal focused usage;
  // preserve cleanly when sticky Ctrl is locked or a screenshot overlay / chord is active.
  window.addEventListener(
    "keyup",
    (ev: KeyboardEvent) => {
      if (ev.key === "Control" || ev.key === "Meta") {
        const lockTransition = recordCtrlTapKeyUp({
          key: ev.key,
          altKey: ev.altKey,
          shiftKey: ev.shiftKey,
          metaKey: ev.metaKey,
        });
        if (lockTransition === "locked" || lockTransition === "unlocked") {
          return;
        }
        if (shouldPreserveCtrlHoverOnKeyRelease(ev)) {
          if (!ctrlLocked) frozenOnBlur = true;
          return;
        }
        const stillHeld = isCtrlNavActive(ev);
        syncCtrlPressedClass(stillHeld);
        if (!stillHeld) {
          frozenOnBlur = false;
          hideCtrlHoverPeek();
          notifyCtrlHoverReset();
        }
      }
    },
    true
  );

  // Instant dismiss on click (e.g. Ctrl+Click jumping to definition) or focused scroll
  window.addEventListener(
    "mousedown",
    (ev: MouseEvent) => {
      soilCtrlTap();
      // The calculator owns this interaction. Avoid dispatching a global
      // editor/decoration reset on every bit flip.
      if ((ev.target as Element | null)?.closest?.(".emde-number-hover")) return;
      frozenOnBlur = false;
      screenshotHoldUntil = 0;
      hideCtrlHoverPeek();
      if (!isCtrlNavActive(ev)) {
        syncCtrlPressedClass(false);
        notifyCtrlHoverReset();
      }
    },
    true
  );

  window.addEventListener(
    "wheel",
    () => {
      soilCtrlTap();
    },
    { capture: true, passive: true }
  );

  // Screenshot-friendly blur: freeze active Ctrl+Hover card & underline while external capture overlay runs;
  // auto-clear cleanly the moment window focus returns to EMDE.
  window.addEventListener("blur", () => {
    soilCtrlTap();
    if (cardEl || document.documentElement.classList.contains("emde-ctrl-pressed")) {
      frozenOnBlur = true;
    }
  });

  window.addEventListener("focus", () => {
    if (frozenOnBlur) {
      frozenOnBlur = false;
      screenshotHoldUntil = 0;
      syncCtrlPressedClass(false);
      hideCtrlHoverPeek();
      if (!ctrlLocked) {
        notifyCtrlHoverReset();
      }
    }
  });

  window.addEventListener(
    "scroll",
    () => {
      if (!document.hasFocus()) return;
      frozenOnBlur = false;
      screenshotHoldUntil = 0;
      hideCtrlHoverPeek();
    },
    true
  );
}

function normalizeDotKind(kind: string): string {
  switch (kind) {
    case "param":
    case "parameter":
      return "param";
    case "local":
      return "local";
    case "global":
    case "var":
    case "variable":
      return "global";
    case "field":
    case "member":
      return "field";
    case "struct":
    case "union":
    case "region":
      return "struct";
    case "fn":
    case "function":
    case "declaration":
    case "label":
      return "fn";
    case "macro":
      return "macro";
    case "enum":
    case "enum_value":
      return "enum";
    case "typedef":
      return "typedef";
    case "number":
      return "number";
    case "header":
      return "header";
    default:
      return "local";
  }
}

function splitTopLevelArgs(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "(" || ch === "[" || ch === "<") depth++;
    else if (ch === ")" || ch === "]" || ch === ">") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Formats multi-parameter C function signatures onto clean indented parameter lines
 * when they would otherwise wrap abruptly mid-parameter, keeping short signatures on 1 line.
 */
function formatPeekSignature(sig: string, dotKind: string): string {
  const trimmed = sig.trim();
  if (dotKind !== "fn" || trimmed.length <= 56) return trimmed;
  const openIdx = trimmed.indexOf("(");
  const closeIdx = trimmed.lastIndexOf(")");
  if (openIdx <= 0 || closeIdx <= openIdx + 1) return trimmed;

  const head = trimmed.slice(0, openIdx + 1);
  const inner = trimmed.slice(openIdx + 1, closeIdx);
  const suffix = trimmed.slice(closeIdx);
  const params = splitTopLevelArgs(inner);
  if (params.length < 2) return trimmed;

  const body = params
    .map((p, i) => `  ${p}${i < params.length - 1 ? "," : ""}`)
    .join("\n");
  return `${head}\n${body}${suffix}`;
}

/**
 * Syntax-highlight C code inside the peek card (preserving multi-line formatting cleanly):
 * - Highlights pointer indirection (`*` / `**`) cleanly on the type/declarator side (never in macro arithmetic or initializers)
 * - Highlights `volatile` with a subtle warm embedded accent
 */
function renderPeekCodeInto(
  host: HTMLElement,
  text: string,
  highlightPointers: boolean,
  scope?: CodeScopeHints,
  lang = "c"
): void {
  host.textContent = "";
  const lines = text.split("\n");
  let seenAssign = false;
  lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) {
      host.appendChild(document.createTextNode("\n"));
    }
    const tokens = tokenizeCodeLine(line, lang, scope);
    for (const tok of tokens) {
      if (tok.kind === "operator" && tok.text === "=") {
        seenAssign = true;
      }
      if (highlightPointers && !seenAssign && tok.kind === "operator" && /^\*+$/.test(tok.text)) {
        const span = document.createElement("span");
        span.className = "emde-peek-ptr";
        span.textContent = tok.text;
        host.appendChild(span);
        continue;
      }
      if (tok.kind === "keyword" && tok.text === "volatile") {
        const span = document.createElement("span");
        span.className = "emde-ts-keyword emde-peek-volatile";
        span.textContent = tok.text;
        host.appendChild(span);
        continue;
      }
      const cls = syntaxKindToClass(tok.kind);
      if (!cls) {
        host.appendChild(document.createTextNode(tok.text));
      } else {
        const span = document.createElement("span");
        span.className = cls;
        span.textContent = tok.text;
        host.appendChild(span);
      }
    }
  });
}

function positionCard(el: HTMLDivElement, rect: CtrlPeekAnchorRect): void {
  const pad = 10;
  const w = el.offsetWidth || 260;
  const h = el.offsetHeight || 54;
  // Left-align gently near the target symbol (CLion / Zed feel) while clamping inside viewport
  let left = Math.round(rect.left - 8);
  left = Math.max(pad, Math.min(left, window.innerWidth - w - pad));

  let top = Math.round(rect.top - h - 9);
  if (top < 46) {
    top = Math.round(rect.bottom + 9);
  }
  top = Math.max(44, Math.min(top, window.innerHeight - h - pad));

  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

function deduplicateEyebrowMeta(rawMeta: string, hasRadices: boolean): string {
  if (!rawMeta || !hasRadices) return rawMeta;
  // When full radices are rendered below, keep non-redundant bitmask range badges (`bit[15]`,
  // `bits[13:0]`), IEEE 754 exponent tags (`S=0 · 2³`, `NaN`, `+Inf`), and fixed-point Q-format readouts (`Q15 = 0.5`).
  const bitMatch = rawMeta.match(/^bits?\[\d+(?::\d+)?\]/);
  if (bitMatch) return bitMatch[0];
  if (/^(?:S=[01]\s*·|NaN|[+-]Inf|Q\d+\s*=)/.test(rawMeta)) return rawMeta;
  return "";
}

function renderCard(info: SymbolPeekInfo, rect: CtrlPeekAnchorRect): void {
  if (!cardEl) {
    cardEl = document.createElement("div");
    cardEl.className = "emde-ctrl-peek";
    cardEl.setAttribute("data-testid", "ctrl-hover-peek");
    cardEl.setAttribute("role", "tooltip");
    document.body.appendChild(cardEl);
  }

  cardEl.replaceChildren();
  const dotKind = normalizeDotKind(info.kind);
  const radices = resolvePeekRadices(info);
  const scopeText = info.scopeLabel?.trim() || "";
  const metaText = deduplicateEyebrowMeta(info.metaRight?.trim() || "", Boolean(radices));
  const docText = info.docComment?.trim() || "";
  const hasSubType = Boolean(info.subType && info.subType.trim());
  const structFields = info.structFields && info.structFields.length > 0 ? info.structFields : null;
  const formattedSig = formatPeekSignature(info.signature, dotKind);
  const hasHeroSig = formattedSig.length > 0;
  const isMultilineSig = formattedSig.includes("\n");

  // Top Eyebrow: NEVER render an orphan dot with empty scope text on the left.
  // When `scopeText` is absent and a hero signature exists, place the micro-dot (and any meta badge) on the hero row.
  const hasEyebrow = Boolean(scopeText) || (Boolean(metaText) && !hasHeroSig);
  if (hasEyebrow) {
    const eyebrow = document.createElement("div");
    eyebrow.className = "emde-ctrl-peek-eyebrow";

    const leftWrap = document.createElement("span");
    leftWrap.className = "emde-ctrl-peek-scope";
    const dot = document.createElement("span");
    dot.className = `emde-ctrl-peek-dot kind-${dotKind}`;
    leftWrap.appendChild(dot);
    if (scopeText) {
      const scopeSpan = document.createElement("span");
      scopeSpan.className = "emde-ctrl-peek-scope-text";
      scopeSpan.textContent = scopeText;
      leftWrap.appendChild(scopeSpan);
    } else if (metaText) {
      const metaSpan = document.createElement("span");
      const tone = info.metaTone || "muted";
      metaSpan.className = `emde-ctrl-peek-meta tone-${tone}`;
      metaSpan.textContent = metaText;
      leftWrap.appendChild(metaSpan);
    }
    eyebrow.appendChild(leftWrap);

    if (scopeText && metaText) {
      const metaSpan = document.createElement("span");
      const tone = info.metaTone || "muted";
      metaSpan.className = `emde-ctrl-peek-meta tone-${tone}`;
      metaSpan.textContent = metaText;
      eyebrow.appendChild(metaSpan);
    }

    cardEl.appendChild(eyebrow);
    cardEl.classList.remove("is-single-line");
  } else {
    cardEl.classList.toggle("is-single-line", !docText && !hasSubType && !radices && !structFields);
  }

  const placeDocInline =
    hasHeroSig &&
    Boolean(docText) &&
    !hasSubType &&
    !structFields &&
    !isMultilineSig &&
    formattedSig.length + docText.length <= 54;

  // When declaration is multi-line or long, place C-native `// comment` directly ABOVE the hero signature
  if (docText && !placeDocInline) {
    const docEl = document.createElement("div");
    docEl.className = "emde-ctrl-peek-doc";
    docEl.textContent = `// ${docText}`;
    cardEl.appendChild(docEl);
  }

  // Hero C Declaration Line (omitted for pure numeric literals to prevent repeating the literal)
  if (hasHeroSig) {
    const heroRow = document.createElement("div");
    heroRow.className = "emde-ctrl-peek-hero";
    if (!hasEyebrow) {
      const dot = document.createElement("span");
      dot.className = `emde-ctrl-peek-dot kind-${dotKind}`;
      heroRow.appendChild(dot);
    }
    const sigEl = document.createElement("code");
    sigEl.className = "emde-ctrl-peek-sig";
    if (dotKind === "header") {
      const pathSpan = document.createElement("span");
      pathSpan.className = "emde-ts-string";
      pathSpan.textContent = formattedSig;
      sigEl.appendChild(pathSpan);
    } else {
      let peekScope: CodeScopeHints | undefined;
      if (dotKind === "fn") {
        peekScope = collectCodeScopes(`${info.signature};`);
      } else if (dotKind === "param") {
        const paramId = info.signature.replace(/\[[^\]]*\]\s*$/, "").trim().match(/([A-Za-z_]\w*)$/)?.[1];
        if (paramId) peekScope = { params: new Set([paramId]) };
      } else if (dotKind === "global") {
        const lhs = info.signature.split("=")[0].replace(/\[[^\]]*\]\s*$/, "").trim();
        const globalId = lhs.match(/([A-Za-z_]\w*)$/)?.[1];
        if (globalId) peekScope = { globals: new Set([globalId]) };
      }
      const peekLang =
        info.language === "asm" || (scopeText && isAsmPath(scopeText))
          ? "asm"
          : info.language === "ld" || (scopeText && isLinkerPath(scopeText))
          ? "ld"
          : "c";
      renderPeekCodeInto(
        sigEl,
        formattedSig,
        peekLang === "c" && dotKind !== "macro" && dotKind !== "enum",
        peekLang === "c" ? peekScope : undefined,
        peekLang
      );
    }
    if (docText && placeDocInline) {
      const inlineDoc = document.createElement("span");
      inlineDoc.className = "emde-ctrl-peek-doc-inline";
      inlineDoc.textContent = `  // ${docText}`;
      sigEl.appendChild(inlineDoc);
    }
    heroRow.appendChild(sigEl);
    if (!hasEyebrow && metaText) {
      const metaSpan = document.createElement("span");
      const tone = info.metaTone || "muted";
      metaSpan.className = `emde-ctrl-peek-meta emde-ctrl-peek-hero-meta tone-${tone}`;
      metaSpan.textContent = metaText;
      heroRow.appendChild(metaSpan);
    }
    cardEl.appendChild(heroRow);
  }

  // Optional desugared typedef line (ONLY when a typedef hides a pointer / function pointer)
  if (hasSubType) {
    const subRow = document.createElement("div");
    subRow.className = "emde-ctrl-peek-sub";
    const arrow = document.createElement("span");
    arrow.className = "emde-ctrl-peek-sub-arrow";
    arrow.textContent = "↳";
    const subCode = document.createElement("code");
    subCode.className = "emde-ctrl-peek-sub-code";
    renderPeekCodeInto(subCode, info.subType!.trim(), true);
    subRow.appendChild(arrow);
    subRow.appendChild(subCode);
    cardEl.appendChild(subRow);
  }

  // Compact struct/union field layout preview (byte offsets + syntax-highlighted types + padding)
  if (structFields) {
    const fieldsHost = document.createElement("div");
    fieldsHost.className = "emde-ctrl-peek-fields";
    fieldsHost.setAttribute("data-testid", "ctrl-peek-fields");

    for (const row of structFields) {
      const rowEl = document.createElement("div");
      rowEl.className = row.isPadding
        ? "emde-ctrl-peek-field-row is-pad"
        : "emde-ctrl-peek-field-row";

      const offEl = document.createElement("span");
      offEl.className = "emde-ctrl-peek-field-off";
      offEl.textContent = row.offset;

      const typeEl = document.createElement("code");
      typeEl.className = "emde-ctrl-peek-field-type";
      if (row.isPadding) {
        typeEl.textContent = row.typeName;
      } else {
        renderPeekCodeInto(typeEl, row.typeName, true);
      }

      const nameEl = document.createElement("span");
      nameEl.className = "emde-ctrl-peek-field-name";
      nameEl.textContent = row.name;

      rowEl.appendChild(offEl);
      rowEl.appendChild(typeEl);
      rowEl.appendChild(nameEl);
      fieldsHost.appendChild(rowEl);
    }

    if (info.structFieldsOmitted && info.structFieldsOmitted > 0) {
      const moreEl = document.createElement("div");
      moreEl.className = "emde-ctrl-peek-fields-more";
      moreEl.textContent = `… +${info.structFieldsOmitted} 字段（Ctrl+点击查看完整布局）`;
      fieldsHost.appendChild(moreEl);
    }

    cardEl.appendChild(fieldsHost);
  }

  // Phase 3.2: SVD register summary strip inside the unified Ctrl+Hover peek card
  if (info.svdRegister) {
    const svd = info.svdRegister;
    const svdHost = document.createElement("div");
    svdHost.className = "emde-ctrl-peek-svd";
    svdHost.setAttribute("data-testid", "ctrl-peek-svd");

    const headRow = document.createElement("div");
    headRow.className = "emde-ctrl-peek-svd-head";

    const badge = document.createElement("span");
    badge.className = "emde-ctrl-peek-svd-badge";
    badge.textContent = `SVD · ${svd.chipName}`;
    headRow.appendChild(badge);

    const addr = document.createElement("code");
    addr.className = "emde-ctrl-peek-svd-addr";
    addr.textContent = `${svd.peripheral}->${svd.register.name} @ ${svd.addressHex} · Reset ${svd.resetHex}`;
    headRow.appendChild(addr);
    svdHost.appendChild(headRow);

    if (svd.register.description) {
      const desc = document.createElement("div");
      desc.className = "emde-ctrl-peek-svd-desc";
      desc.textContent = svd.register.description;
      svdHost.appendChild(desc);
    }

    if (svd.register.fields.length > 0) {
      const bits = document.createElement("div");
      bits.className = "emde-ctrl-peek-svd-bits";
      const previewFields = svd.register.fields.slice(0, 6).map((f) => {
        const range =
          f.bitWidth === 1 ? `[${f.bitOffset}]` : `[${f.bitOffset + f.bitWidth - 1}:${f.bitOffset}]`;
        return `${f.name}${range}`;
      });
      const more =
        svd.register.fields.length > 6 ? ` +${svd.register.fields.length - 6}` : "";
      bits.textContent = `${previewFields.join(" · ")}${more}`;
      svdHost.appendChild(bits);
    }

    cardEl.appendChild(svdHost);
  }

  // Unified compact HEX / DEC / BIN radix readout for pure numeric literals, numeric macros & enum constants
  if (radices) {
    const radHost = document.createElement("div");
    radHost.className =
      hasHeroSig || hasSubType
        ? "emde-ctrl-peek-radices has-top-divider"
        : "emde-ctrl-peek-radices";
    radHost.setAttribute("data-testid", "ctrl-peek-radices");

    const rows: Array<[string, RadixKind, string]> =
      radices.isFloat && radices.ieee754
        ? [
            ["DEC", "dec", radices.decFormatted ?? String(radices.floatValue ?? 0)],
            ...(radices.scientific
              ? ([["SCI", "sci", radices.scientific]] as [string, RadixKind, string][])
              : []),
            ["f32", "f32", radices.ieee754.f32Hex],
            ["f64", "f64", radices.ieee754.f64Hex],
            ...(radices.exactIntHex
              ? ([["HEX", "hex", radices.exactIntHex]] as [string, RadixKind, string][])
              : []),
          ]
        : [
            ["HEX", "hex", radices.hex],
            ["DEC", "dec", radices.decPrimary],
            ...(radices.scientific
              ? ([["SCI", "sci", radices.scientific]] as [string, RadixKind, string][])
              : []),
            ...(radices.altIntLabel && radices.altIntValue
              ? ([[radices.altIntLabel, "i32", radices.altIntValue]] as [string, RadixKind, string][])
              : []),
            ["BIN", "bin", radices.binGrouped],
            ...(radices.ascii
              ? ([["ASCII", "ascii", radices.ascii]] as [string, RadixKind, string][])
              : []),
          ];

    for (const [label, kind, val] of rows) {
      const row = document.createElement("div");
      row.className = `emde-ctrl-peek-radix-row kind-${kind}`;

      const k = document.createElement("span");
      k.className = `emde-nh-key kind-${kind}`;
      k.textContent = label;

      const v = document.createElement("code");
      v.className = `emde-nh-val kind-${kind}`;
      populateFormattedValue(v, kind, val);

      row.appendChild(k);
      row.appendChild(v);
      radHost.appendChild(row);
    }

    cardEl.appendChild(radHost);
  }

  positionCard(cardEl, rect);
}

export function hideCtrlHoverPeek(): void {
  requestSeq += 1;
  activeCacheKey = null;
  pendingCacheKey = null;
  pendingAnchorRect = null;
  if (pendingTimer !== null) {
    window.clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  if (graceHideTimer !== null) {
    window.clearTimeout(graceHideTimer);
    graceHideTimer = null;
  }
  if (cardEl) {
    cardEl.remove();
    cardEl = null;
  }
}

/**
 * Gracefully hides the peek card after a tiny 65ms glide window when moving across `->`, `.`, or
 * whitespace while Ctrl remains held. Eliminates cold-start flicker when gliding from `motor` to `vbus_mv`.
 */
export function scheduleHideCtrlHoverPeek(delayMs = GLIDE_HIDE_GRACE_MS): void {
  pendingCacheKey = null;
  pendingAnchorRect = null;
  if (pendingTimer !== null) {
    window.clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  requestSeq += 1;
  if (!cardEl) {
    activeCacheKey = null;
    return;
  }
  if (graceHideTimer !== null) return;
  graceHideTimer = window.setTimeout(() => {
    graceHideTimer = null;
    hideCtrlHoverPeek();
  }, delayMs);
}

export function requestCtrlHoverPeek(req: CtrlPeekRequest): void {
  ensureCtrlHoverGlobalTracking();
  if (!canShowPeek()) {
    hideCtrlHoverPeek();
    return;
  }

  if (graceHideTimer !== null) {
    window.clearTimeout(graceHideTimer);
    graceHideTimer = null;
  }

  const fullKey = `${activeAbiKey}|${req.cacheKey}`;

  // Already rendered for this exact symbol: keep rock-steady without re-querying
  if (activeCacheKey === fullKey && cardEl) {
    positionCard(cardEl, req.anchorRect);
    return;
  }

  // Already waiting on settle timer OR awaiting async clangd IPC for this exact symbol:
  // NEVER reset the timer or abort the in-flight request on 1px mouse tremor or key-repeat!
  if (pendingCacheKey === fullKey) {
    pendingAnchorRect = req.anchorRect;
    return;
  }

  if (pendingTimer !== null) {
    window.clearTimeout(pendingTimer);
    pendingTimer = null;
  }

  const seq = ++requestSeq;
  pendingCacheKey = fullKey;
  pendingAnchorRect = req.anchorRect;
  const isWarm = cardEl !== null;

  const execute = async () => {
    pendingTimer = null;
    if (seq !== requestSeq) return;
    if (!canShowPeek()) return hideCtrlHoverPeek();
    if (!document.documentElement.classList.contains("emde-ctrl-pressed")) {
      hideCtrlHoverPeek();
      return;
    }

    let info: SymbolPeekInfo | null;
    if (peekCache.has(fullKey)) {
      info = peekCache.get(fullKey) ?? null;
    } else {
      try {
        info = await req.fetchPeek();
      } catch {
        info = null;
      }
      if (seq !== requestSeq) return;
      if (peekCache.size >= MAX_CACHE_ENTRIES) {
        const oldest = peekCache.keys().next().value;
        if (oldest !== undefined) peekCache.delete(oldest);
      }
      peekCache.set(fullKey, info);
    }

    if (seq !== requestSeq) return;
    if (!canShowPeek()) return hideCtrlHoverPeek();
    if (!document.documentElement.classList.contains("emde-ctrl-pressed")) {
      hideCtrlHoverPeek();
      return;
    }

    const finalRect = pendingAnchorRect ?? req.anchorRect;
    pendingCacheKey = null;

    if (!info) {
      if (cardEl) {
        cardEl.remove();
        cardEl = null;
      }
      activeCacheKey = null;
      return;
    }

    activeCacheKey = fullKey;
    renderCard(info, finalRect);
  };

  if (isWarm && peekCache.has(fullKey)) {
    void execute();
    return;
  }

  pendingTimer = window.setTimeout(
    () => void execute(),
    isWarm ? WARM_FOLLOW_MS : COLD_SETTLE_MS
  );
}
