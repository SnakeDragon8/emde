import { TextSelection } from "prosemirror-state";
import type { EditorView as PMView } from "prosemirror-view";
import type {
  AnchorCheckResult,
  F8HighlightEntry,
  ThemeMode,
  ViewMode,
} from "@/types/emde";
import { notifySemanticsRefresh } from "./codeSemantics";
import {
  getLastCtrlPointerCoords,
  subscribeCtrlLock,
} from "./ctrlHoverPeek";

export const CODEBLOCK_SCROLL_ROOT_SELECTOR = ".emde-document-scroll, .emde-ctx-md-rendered";

export interface CodeLineScrollOptions {
  instant?: boolean;
  flash?: boolean;
  persistent?: boolean;
  symbol?: string;
  onScrolled?: () => void;
  shouldContinue?: () => boolean;
}

export interface CodeBlockRegistryEntry {
  readonly dom: HTMLElement;
  readonly isReadOnly: boolean;
  isCmMounted(): boolean;
  startAnalysis(): void;
  refreshSemantics(): void;
  ensurePrintSemantics(): Promise<void>;
  setPrintSource(printing: boolean): void;
  applyF8Highlights(entries: F8HighlightEntry[]): void;
  refreshTheme(theme: ThemeMode): void;
  refreshViewMode(mode: ViewMode): void;
  applyAnchorChecks(results: AnchorCheckResult[]): void;
  matchesAnchor(src: string, locatorLabel: string): boolean;
  toggleDriftDrawerPublic(): void;
  focusAndOpenDriftDrawerPublic(): void;
  syncIfDrifted(): boolean;
  clearSelectionIfInactive(): void;
  clearFocusHighlight(): void;
  applySearchHighlight(
    query: string,
    activeLocalRange: { from: number; to: number } | null,
    scrollContainer: HTMLElement | null
  ): boolean;
  isCodeEditable(): boolean;
  hoverAtPointer(hit: Element, pt: { x: number; y: number }): void;
  scrollToCodeLine(
    oneBasedLine: number,
    scrollContainer: HTMLElement | null,
    opts?: CodeLineScrollOptions
  ): boolean;
}

const activeCodeBlockViews = new Set<CodeBlockRegistryEntry>();
const codeBlocksByEditor = new WeakMap<PMView, Set<CodeBlockRegistryEntry>>();
const latestAnchorChecksByEditor = new WeakMap<PMView, AnchorCheckResult[]>();
const blocksByDom = new WeakMap<Element, CodeBlockRegistryEntry>();
const proximityObservers = new WeakMap<Element, IntersectionObserver>();
let fallbackProximityObserver: IntersectionObserver | undefined;

// P1-F3: Budget proximity-triggered CM6 lazy mounts to at most 2 blocks per animation frame
// so fast scrolling past 40+ code blocks never triggers a single 300ms+ synchronous mount spike.
const MAX_CM_MOUNTS_PER_FRAME = 4;
const pendingMountQueue = new Set<CodeBlockRegistryEntry>();
let mountQueueRaf = 0;

function drainMountQueue(): void {
  mountQueueRaf = 0;
  let budget = MAX_CM_MOUNTS_PER_FRAME;
  for (const entry of pendingMountQueue) {
    pendingMountQueue.delete(entry);
    if (!activeCodeBlockViews.has(entry)) continue;
    entry.startAnalysis();
    budget -= 1;
    if (budget <= 0) break;
  }
  if (pendingMountQueue.size > 0) {
    mountQueueRaf = requestAnimationFrame(drainMountQueue);
  }
}

function scheduleProximityMount(entry: CodeBlockRegistryEntry): void {
  if (entry.isCmMounted()) {
    entry.startAnalysis();
    return;
  }
  if (typeof requestAnimationFrame === "undefined") {
    entry.startAnalysis();
    return;
  }
  pendingMountQueue.add(entry);
  if (!mountQueueRaf) {
    mountQueueRaf = requestAnimationFrame(drainMountQueue);
  }
}

function getScopedCodeBlocks(pmView?: PMView | null): Iterable<CodeBlockRegistryEntry> {
  if (!pmView) return activeCodeBlockViews;
  return codeBlocksByEditor.get(pmView) ?? [];
}

function getProximityObserver(scrollRoot: Element | null): IntersectionObserver {
  if (!scrollRoot) {
    return (fallbackProximityObserver ??= new IntersectionObserver(
      (entries, observer) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            observer.unobserve(entry.target);
            const view = blocksByDom.get(entry.target);
            if (view) scheduleProximityMount(view);
          }
        }
      },
      { rootMargin: "1800px 0px" }
    ));
  }
  let obs = proximityObservers.get(scrollRoot);
  if (!obs) {
    obs = new IntersectionObserver(
      (entries, observer) => {
        if ((scrollRoot as HTMLElement).clientHeight === 0) return;
        for (const entry of entries) {
          if (entry.isIntersecting) {
            observer.unobserve(entry.target);
            const view = blocksByDom.get(entry.target);
            if (view) scheduleProximityMount(view);
          }
        }
      },
      { root: scrollRoot, rootMargin: "1800px 0px" }
    );
    proximityObservers.set(scrollRoot, obs);
  }
  return obs;
}

let unsubscribeGlobalCtrlLock: (() => void) | null = null;

function hoverCodeBlockAtLastPointer(): void {
  const pt = getLastCtrlPointerCoords();
  if (!pt) return;
  const hit = document.elementFromPoint(pt.x, pt.y);
  const block = hit?.closest(".emde-codeblock-wrapper");
  if (hit && block) blocksByDom.get(block)?.hoverAtPointer(hit, pt);
}

function onCtrlPress(ev: KeyboardEvent) {
  if (ev.repeat || (ev.key !== "Control" && ev.key !== "Meta")) return;
  hoverCodeBlockAtLastPointer();
}

export function registerCodeBlockView(
  entry: CodeBlockRegistryEntry,
  pmView: PMView
): void {
  blocksByDom.set(entry.dom, entry);
  if (!activeCodeBlockViews.size) {
    window.addEventListener("keydown", onCtrlPress);
    unsubscribeGlobalCtrlLock = subscribeCtrlLock((locked) => {
      if (locked) hoverCodeBlockAtLastPointer();
    });
  }
  activeCodeBlockViews.add(entry);
  let editorSet = codeBlocksByEditor.get(pmView);
  if (!editorSet) {
    editorSet = new Set();
    codeBlocksByEditor.set(pmView, editorSet);
  }
  editorSet.add(entry);
}

export function unregisterCodeBlockView(
  entry: CodeBlockRegistryEntry,
  pmView: PMView
): void {
  pendingMountQueue.delete(entry);
  blocksByDom.delete(entry.dom);
  activeCodeBlockViews.delete(entry);
  const editorSet = codeBlocksByEditor.get(pmView);
  if (editorSet) {
    editorSet.delete(entry);
    if (editorSet.size === 0) codeBlocksByEditor.delete(pmView);
  }
  if (!activeCodeBlockViews.size) {
    if (mountQueueRaf) {
      cancelAnimationFrame(mountQueueRaf);
      mountQueueRaf = 0;
    }
    pendingMountQueue.clear();
    window.removeEventListener("keydown", onCtrlPress);
    unsubscribeGlobalCtrlLock?.();
    unsubscribeGlobalCtrlLock = null;
    fallbackProximityObserver?.disconnect();
    fallbackProximityObserver = undefined;
  }
}

export function observeCodeBlockProximity(
  dom: HTMLElement,
  pmView: PMView
): IntersectionObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  const scrollRoot = pmView.dom.closest(CODEBLOCK_SCROLL_ROOT_SELECTOR);
  const obs = getProximityObserver(scrollRoot);
  obs.observe(dom);
  return obs;
}

export function getLatestEditorAnchorChecks(pmView: PMView): AnchorCheckResult[] | undefined {
  return latestAnchorChecksByEditor.get(pmView);
}

export function getCodeBlockViewForDom(dom: Element | null): CodeBlockRegistryEntry | undefined {
  return dom ? blocksByDom.get(dom) : undefined;
}

export function countMountedCmBlocks(pmView: PMView): number {
  let count = 0;
  for (const nv of getScopedCodeBlocks(pmView)) {
    if (nv.isCmMounted()) count += 1;
  }
  return count;
}

export function refreshCodeSemantics(): void {
  for (const block of activeCodeBlockViews) block.refreshSemantics();
  notifySemanticsRefresh();
}

// CodeMirror virtualizes long documents. Materialize text only during printing.
export async function preparePrintSemantics(): Promise<void> {
  await Promise.all(
    Array.from(activeCodeBlockViews)
      .filter((b) => !b.isReadOnly)
      .map((block) => block.ensurePrintSemantics())
  );
}

export function preparePrintSources(printing: boolean): void {
  for (const view of activeCodeBlockViews) {
    if (!view.isReadOnly) view.setPrintSource(printing);
  }
}

export function broadcastF8Highlights(entries: F8HighlightEntry[], pmView?: PMView | null): void {
  for (const nv of getScopedCodeBlocks(pmView)) {
    nv.applyF8Highlights(entries);
  }
}

export function broadcastThemeToCodeBlocks(theme: ThemeMode, pmView?: PMView | null): void {
  for (const nv of getScopedCodeBlocks(pmView)) {
    nv.refreshTheme(theme);
  }
}

export function broadcastViewModeToCodeBlocks(mode: ViewMode, pmView?: PMView | null): void {
  for (const nv of getScopedCodeBlocks(pmView)) {
    nv.refreshViewMode(mode);
  }
}

export function broadcastAnchorChecksToCodeBlocks(
  results: AnchorCheckResult[],
  pmView?: PMView | null
): void {
  if (pmView) {
    latestAnchorChecksByEditor.set(pmView, results);
  }
  for (const nv of getScopedCodeBlocks(pmView)) {
    if (!nv.isReadOnly) nv.applyAnchorChecks(results);
  }
}

export function syncAllDriftedCodeBlocks(pmView?: PMView | null): number {
  let count = 0;
  for (const nv of Array.from(getScopedCodeBlocks(pmView))) {
    if (!nv.isReadOnly && nv.syncIfDrifted()) count += 1;
  }
  return count;
}

export function toggleDriftDrawerForAnchor(
  src: string,
  locatorLabel: string,
  pmView?: PMView | null
): boolean {
  for (const nv of getScopedCodeBlocks(pmView)) {
    if (!nv.isReadOnly && nv.matchesAnchor(src, locatorLabel)) {
      nv.toggleDriftDrawerPublic();
      return true;
    }
  }
  return false;
}

export function focusDriftDrawerForAnchor(
  src: string,
  locatorLabel: string,
  pmView?: PMView | null
): boolean {
  for (const nv of getScopedCodeBlocks(pmView)) {
    if (!nv.isReadOnly && nv.matchesAnchor(src, locatorLabel)) {
      nv.focusAndOpenDriftDrawerPublic();
      return true;
    }
  }
  return false;
}

export function syncSingleDriftAnchor(
  src: string,
  locatorLabel: string,
  pmView?: PMView | null
): boolean {
  for (const nv of getScopedCodeBlocks(pmView)) {
    if (!nv.isReadOnly && nv.matchesAnchor(src, locatorLabel)) {
      return nv.syncIfDrifted();
    }
  }
  return false;
}

export function clearOtherCodeBlockSelections(except?: CodeBlockRegistryEntry): void {
  for (const nv of activeCodeBlockViews) {
    if (nv !== except) {
      nv.clearSelectionIfInactive();
    }
  }
}

export function clearCodeBlockFocusHighlights(
  pmView?: PMView | null,
  except?: CodeBlockRegistryEntry
): void {
  for (const nv of getScopedCodeBlocks(pmView)) {
    if (nv !== except) {
      nv.clearFocusHighlight();
    }
  }
}

/**
 * Broadcasts Ctrl+F query highlights into every embedded CodeMirror 6 code block in `pmView`
 * and scrolls directly to the matched CM6 line when `activeMatch` falls inside a code block.
 * Returns true if a code block handled scrolling to `activeMatch`.
 */
export function broadcastSearchToCodeBlocks(
  pmView: PMView,
  query: string,
  activeMatch: { from: number; to: number } | null,
  scrollContainer: HTMLElement | null
): boolean {
  let activeBlockDom: Element | null = null;
  let activeLocalRange: { from: number; to: number } | null = null;
  if (query.trim() && activeMatch) {
    try {
      const $from = pmView.state.doc.resolve(activeMatch.from);
      if ($from.parent.type.name === "code_block") {
        const blockPos = $from.before();
        const contentStart = blockPos + 1;
        const dom = pmView.nodeDOM(blockPos);
        if (dom instanceof Element) {
          activeBlockDom = dom;
          activeLocalRange = {
            from: Math.max(0, activeMatch.from - contentStart),
            to: Math.max(0, activeMatch.to - contentStart),
          };
        }
      }
    } catch {
      // ignore out-of-range positions
    }
  }

  let handledScroll = false;
  for (const nv of getScopedCodeBlocks(pmView)) {
    const isTarget = Boolean(activeBlockDom && nv.dom === activeBlockDom);
    if (
      nv.applySearchHighlight(
        query,
        isTarget ? activeLocalRange : null,
        isTarget ? scrollContainer : null
      )
    ) {
      handledScroll = true;
    }
  }
  return handledScroll;
}

export function enterCodeBlockFromProse(pmView: PMView, dir: -1 | 1): boolean {
  const { $head, empty } = pmView.state.selection;
  if (!empty) return false;
  if (!pmView.endOfTextblock(dir > 0 ? "down" : "up")) return false;
  const pos = dir > 0 ? $head.after() : $head.before();
  if (pos < 0 || pos > pmView.state.doc.content.size) return false;
  const target = dir > 0 ? pmView.state.doc.nodeAt(pos) : pmView.state.doc.resolve(pos).nodeBefore;
  if (target && target.type.name === "code_block") {
    const targetPos = dir > 0 ? pos : pos - target.nodeSize;
    const nodeDom = pmView.nodeDOM(targetPos);
    const cbView = nodeDom instanceof Element ? blocksByDom.get(nodeDom) : undefined;
    if (cbView && !cbView.isCodeEditable()) {
      return false;
    }
    const inside = dir > 0 ? pos + 1 : pos - 1;
    pmView.dispatch(pmView.state.tr.setSelection(TextSelection.create(pmView.state.doc, inside)));
    return true;
  }
  return false;
}
