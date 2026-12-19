export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function modKey(key: string): string {
  return isMacPlatform() ? `⌘${key}` : `Ctrl+${key}`;
}
