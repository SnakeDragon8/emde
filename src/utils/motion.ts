/**
 * Unified interaction, popover & layout transition constants/helpers across EMDE.
 * Every selection popover, collapse/expand container, and preview/source transition
 * shares the exact same poised rhythm and cubic-bezier(0.22, 1, 0.36, 1) curve.
 */
export const EMDE_POPOVER_SETTLE_MS = 260;
export const EMDE_POPOVER_LEAVE_MS = 160;
export const EMDE_MULTICLICK_MS = 250;
export const EMDE_COPY_DISMISS_MS = 160;
export const EMDE_POPOVER_EXIT_MS = 100;
export const EMDE_POPOVER_WARM_WINDOW_MS = 450;
export const EMDE_EXPAND_DURATION_MS = 190;

const activeHeightCleanups = new WeakMap<HTMLElement, () => void>();

/**
 * Smoothly animates an element's height from `fromHeight` to its newly laid-out natural height,
 * using EMDE's unified `--emde-motion-expand` / `--emde-motion-ease` curve.
 * Automatically cancels any in-flight animation on rapid re-toggles so height never gets stuck.
 */
export function animateHeightTransition(
  el: HTMLElement,
  fromHeight: number,
  onFinish?: () => void
): void {
  const prevCleanup = activeHeightCleanups.get(el);
  if (prevCleanup) {
    prevCleanup();
  }

  // Respect user reduced-motion preference
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  ) {
    el.style.height = "";
    el.style.overflow = "";
    el.style.transition = "";
    onFinish?.();
    return;
  }

  // Measure target natural height cleanly
  el.style.transition = "none";
  el.style.height = "auto";
  const toHeight = el.scrollHeight;

  if (Math.abs(toHeight - fromHeight) < 2) {
    el.style.height = "";
    el.style.overflow = "";
    el.style.transition = "";
    onFinish?.();
    return;
  }

  el.style.height = `${Math.round(fromHeight)}px`;
  el.style.overflow = "hidden";
  // Force synchronous layout flush so the transition starts cleanly from `fromHeight`
  void el.offsetHeight;

  let finished = false;
  let timer: number | null = null;

  const cleanup = (invokeCallback: boolean) => {
    if (finished) return;
    finished = true;
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    el.removeEventListener("transitionend", onEnd);
    activeHeightCleanups.delete(el);
    el.style.height = "";
    el.style.overflow = "";
    el.style.transition = "";
    if (invokeCallback) onFinish?.();
  };

  const onEnd = (ev: TransitionEvent) => {
    if (ev.target === el && ev.propertyName === "height") {
      cleanup(true);
    }
  };

  activeHeightCleanups.set(el, () => cleanup(false));
  el.addEventListener("transitionend", onEnd);
  el.style.transition = `height ${EMDE_EXPAND_DURATION_MS}ms var(--emde-motion-ease)`;
  el.style.height = `${Math.round(toHeight)}px`;

  timer = window.setTimeout(() => cleanup(true), EMDE_EXPAND_DURATION_MS + 60);
}

/**
 * Replays EMDE's subtle unified content crossfade (`emdeViewEnter`) on a swapped view container.
 */
export function replayViewFadeIn(el: HTMLElement): void {
  el.classList.remove("emde-view-enter");
  void el.offsetWidth;
  el.classList.add("emde-view-enter");
}
