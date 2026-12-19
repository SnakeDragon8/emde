/**
 * Global Single-Focus Interaction Bus:
 * Ensures at most ONE editor surface (ProseMirror prose/chip, any CodeBlock CM6 instance,
 * or SourceEditor) holds an active selection or focus ring at any moment — eliminating
 * scattered cross-component cleanup patches.
 */

type ClearSelectionFn = () => void;

const surfaces = new Map<string, ClearSelectionFn>();
let activeOwnerId: string | null = null;
let seq = 0;

export function createSurfaceId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

export function registerInteractionSurface(id: string, clearSelection: ClearSelectionFn): () => void {
  surfaces.set(id, clearSelection);
  return () => {
    surfaces.delete(id);
    if (activeOwnerId === id) activeOwnerId = null;
  };
}

/**
 * Claims global interaction focus for `ownerId` and notifies every other registered surface
 * to cleanly release its text selection, chip ring, and passive popovers.
 */
export function claimInteractionFocus(ownerId: string): void {
  activeOwnerId = ownerId;
  for (const [id, clearFn] of surfaces.entries()) {
    if (id !== ownerId) {
      clearFn();
    }
  }
}

export function getActiveInteractionOwner(): string | null {
  return activeOwnerId;
}
