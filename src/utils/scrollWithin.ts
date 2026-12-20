/**
 * Scroll `el` strictly inside `container` without ever invoking `Element.scrollIntoView()`,
 * which in Chromium/WebView2 scrolls ALL scrollable ancestors (including `overflow: hidden`
 * layout shells such as `.emde-main-layout`, `.emde-right-inspector`, `#root`, and `body`).
 */
export function scrollElementWithinContainer(
  el: HTMLElement | null,
  container: HTMLElement | null,
  opts?: {
    block?: "start" | "center" | "nearest";
    behavior?: ScrollBehavior;
    offsetTop?: number;
  }
): boolean {
  if (!el || !container) return false;
  const block = opts?.block ?? "center";
  const behavior = opts?.behavior ?? "auto";
  const offsetTop = opts?.offsetTop ?? 24;

  const elRect = el.getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  if (cRect.height <= 0) return false;

  const relTop = elRect.top - cRect.top + container.scrollTop;
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);

  let targetTop: number;
  if (block === "start") {
    targetTop = relTop - offsetTop;
  } else if (block === "nearest") {
    const relBottom = relTop + elRect.height;
    const viewTop = container.scrollTop + offsetTop;
    const viewBottom = container.scrollTop + container.clientHeight - offsetTop;
    if (relTop >= viewTop && relBottom <= viewBottom) {
      return false;
    }
    targetTop = relTop < viewTop ? relTop - offsetTop : relBottom - container.clientHeight + offsetTop;
  } else {
    targetTop = relTop - Math.max(24, (container.clientHeight - elRect.height) / 2);
  }

  const clamped = Math.max(0, Math.min(maxScroll, Math.round(targetTop)));
  if (Math.abs(container.scrollTop - clamped) <= 2) {
    return false;
  }
  if (behavior === "smooth") {
    container.scrollTo({ top: clamped, behavior: "smooth" });
  } else {
    container.scrollTop = clamped;
  }
  return true;
}

/**
 * Scroll `el` horizontally strictly inside `container` without nudging any ancestor container.
 */
export function scrollElementHorizontalWithinContainer(
  el: HTMLElement | null,
  container: HTMLElement | null,
  padding = 8
): void {
  if (!el || !container) return;
  const elRect = el.getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  if (cRect.width <= 0) return;

  if (elRect.left < cRect.left + padding) {
    container.scrollLeft = Math.max(0, container.scrollLeft - (cRect.left + padding - elRect.left));
  } else if (elRect.right > cRect.right - padding) {
    container.scrollLeft += elRect.right - (cRect.right - padding);
  }
}
