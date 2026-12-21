import { closeHistory } from "prosemirror-history";
import type { Node as PMNode } from "prosemirror-model";
import type { EditorView as PMView } from "prosemirror-view";
import type { AnchorCheckResult } from "@/types/emde";
import { parseSourceAnchorMeta } from "@/utils/anchorComment";
import { ICON_SYNC_12 } from "@/utils/icons";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";
import { registerBlockingOverlay } from "@/utils/overlayBus";
import { scrollElementWithinContainer } from "@/utils/scrollWithin";
import { renderDriftDrawerInto } from "./driftDrawer";
import { CODEBLOCK_SCROLL_ROOT_SELECTOR } from "./codeBlockRegistry";

export interface PairedAnchorComment {
  commentPos: number;
  commentNode: PMNode;
  src: string;
  locatorLabel: string;
}

export interface CodeBlockDriftHost {
  dom: HTMLElement;
  bodyEl: HTMLDivElement;
  driftBtn: HTMLButtonElement;
  driftDrawerEl: HTMLDivElement;
  pmView: PMView;
  getNode: () => PMNode;
  getPos: () => number | undefined;
  getLang: () => string;
  ensureUncollapsedForDrawer: () => void;
  onAnchorSynced?: (label: string) => void;
}

export class CodeBlockDriftController {
  private host: CodeBlockDriftHost;
  private driftState: AnchorCheckResult | null = null;
  private drawerOpen = false;
  private releaseEscapeOverlay: (() => void) | null = null;

  constructor(host: CodeBlockDriftHost) {
    this.host = host;
  }

  public get hasDrift(): boolean {
    return this.driftState?.status === "drifted";
  }

  public get liveStartLine(): number | undefined {
    return this.driftState?.liveStartLine ?? undefined;
  }

  public getPairedAnchorComment(): PairedAnchorComment | null {
    const pos = this.host.getPos();
    if (pos === undefined) return null;
    try {
      const $pos = this.host.pmView.state.doc.resolve(pos);
      const idx = $pos.index(0);
      if (idx <= 0) return null;
      const prev = this.host.pmView.state.doc.child(idx - 1);
      if (prev.type.name !== "html_comment") return null;
      const meta = parseSourceAnchorMeta(String(prev.attrs.content || ""));
      if (!meta || !meta.locatorLabel) return null;
      return {
        commentPos: pos - prev.nodeSize,
        commentNode: prev,
        src: meta.src,
        locatorLabel: meta.locatorLabel,
      };
    } catch {
      return null;
    }
  }

  public applyAnchorChecks(results: AnchorCheckResult[]): void {
    const paired = this.getPairedAnchorComment();
    if (!paired) {
      this.driftState = null;
      this.host.driftBtn.style.display = "none";
      this.host.dom.classList.remove("is-drifted");
      if (this.drawerOpen) this.setDrawerOpen(false);
      return;
    }
    const hit =
      results.find((r) => r.src === paired.src && r.locatorLabel === paired.locatorLabel) ?? null;
    this.driftState = hit;
    if (hit && hit.status === "drifted") {
      const stats = hit.diff ? ` +${hit.diff.added}/-${hit.diff.removed}` : "";
      this.host.driftBtn.innerHTML = `${ICON_SYNC_12}<span>对比 / 同步${stats}</span>`;
      this.host.driftBtn.title = `${hit.src} › ${hit.locatorLabel}`;
      this.host.driftBtn.style.display = "inline-flex";
      this.host.dom.classList.add("is-drifted");
      if (this.drawerOpen) this.renderDrawer();
    } else {
      this.host.driftBtn.style.display = "none";
      this.host.dom.classList.remove("is-drifted");
      if (this.drawerOpen) this.setDrawerOpen(false);
    }
  }

  public matchesAnchor(src: string, locatorLabel: string): boolean {
    const paired = this.getPairedAnchorComment();
    return Boolean(
      paired &&
        paired.src === src &&
        paired.locatorLabel === locatorLabel &&
        this.driftState?.status === "drifted"
    );
  }

  public toggleDrawer(): void {
    if (!this.driftState || this.driftState.status !== "drifted") return;
    this.setDrawerOpen(!this.drawerOpen);
  }

  public focusAndOpenDrawer(): void {
    if (!this.driftState || this.driftState.status !== "drifted") return;
    if (!this.drawerOpen) {
      this.setDrawerOpen(true);
    }
    const scroller = this.host.dom.closest(CODEBLOCK_SCROLL_ROOT_SELECTOR) as HTMLElement | null;
    scrollElementWithinContainer(this.host.dom, scroller, {
      block: "center",
      behavior: "smooth",
    });
  }

  private cleanupEscapeOverlay(): void {
    this.releaseEscapeOverlay?.();
    this.releaseEscapeOverlay = null;
  }

  private setDrawerOpen(open: boolean): void {
    if (this.drawerOpen === open) return;
    const fromHeight = this.host.bodyEl.getBoundingClientRect().height;
    this.drawerOpen = open;
    this.cleanupEscapeOverlay();
    if (open) {
      this.host.ensureUncollapsedForDrawer();
      this.renderDrawer();
      this.host.driftDrawerEl.style.display = "block";
      replayViewFadeIn(this.host.driftDrawerEl);
      this.releaseEscapeOverlay = registerBlockingOverlay("drift-drawer", {
        onEscape: () => this.setDrawerOpen(false),
      });
    } else {
      this.host.driftDrawerEl.style.display = "none";
      this.host.driftDrawerEl.innerHTML = "";
    }
    animateHeightTransition(this.host.bodyEl, fromHeight);
  }

  private renderDrawer(): void {
    this.host.driftDrawerEl.innerHTML = "";
    const st = this.driftState;
    if (!st || st.status !== "drifted") return;
    renderDriftDrawerInto(
      this.host.driftDrawerEl,
      st,
      this.host.getLang() || "c",
      () => {
        this.syncIfDrifted();
      },
      () => this.setDrawerOpen(false)
    );
  }

  /** Atomically replaces BOTH code_block text and paired html_comment hash in ONE Ctrl+Z transaction. */
  public syncIfDrifted(): boolean {
    const st = this.driftState;
    if (!st || st.status !== "drifted" || st.liveCode === null) return false;
    const pos = this.host.getPos();
    const paired = this.getPairedAnchorComment();
    if (pos === undefined) return false;

    const tr = this.host.pmView.state.tr;
    // Update code block body first (higher position, so lower comment pos doesn't shift!)
    const start = pos + 1;
    const end = start + this.host.getNode().textContent.length;
    if (st.liveCode.length > 0) {
      tr.replaceWith(start, end, this.host.pmView.state.schema.text(st.liveCode));
    } else {
      tr.delete(start, end);
    }

    if (paired && st.updatedComment) {
      tr.setNodeMarkup(paired.commentPos, undefined, {
        ...paired.commentNode.attrs,
        content: st.updatedComment,
      });
    }

    this.host.pmView.dispatch(closeHistory(tr));
    this.setDrawerOpen(false);
    this.host.onAnchorSynced?.(`${st.src} › ${st.locatorLabel}`);
    return true;
  }

  public destroy(): void {
    this.cleanupEscapeOverlay();
  }
}
