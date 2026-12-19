/**
 * Shared foundational interaction guards for custom ProseMirror atom NodeViews
 * (MathNodeView, FrontmatterNodeView, DiagramEmbedNodeView, and future hardware viewers).
 *
 * Eliminates duplicated one-off workarounds for:
 *  - ProseMirror's automatic `draggable="true"` on selected atom nodes (which hijacks textarea drag-select)
 *  - Outer `contentEditable` caret/selection interference
 *  - Reliable outside-click commit/dismiss even when clicking non-focusable margins
 */

export function isolateAtomNodeView(dom: HTMLElement, isEditing: () => boolean): void {
  dom.contentEditable = "false";
  dom.draggable = false;
  dom.addEventListener("dragstart", (ev) => {
    if (isEditing()) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  });
}

export function bindNativeTextInputGuards(
  hostDom: HTMLElement,
  input: HTMLInputElement | HTMLTextAreaElement
): void {
  input.draggable = false;
  const stopBubble = (ev: Event) => ev.stopPropagation();
  input.addEventListener("mousedown", (ev) => {
    hostDom.draggable = false;
    ev.stopPropagation();
  });
  input.addEventListener("pointerdown", stopBubble);
  input.addEventListener("mousemove", stopBubble);
  input.addEventListener("mouseup", stopBubble);
  input.addEventListener("click", stopBubble);
  input.addEventListener("dblclick", stopBubble);
  input.addEventListener("selectstart", stopBubble);
  input.addEventListener("dragstart", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
  });
}

export function bindOutsideDismiss(
  container: HTMLElement,
  onOutside: () => void
): () => void {
  const onDown = (ev: MouseEvent) => {
    const target = ev.target as Node | null;
    if (target && !container.contains(target)) {
      onOutside();
    }
  };
  document.addEventListener("mousedown", onDown, true);
  return () => document.removeEventListener("mousedown", onDown, true);
}
