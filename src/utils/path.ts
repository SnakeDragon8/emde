/**
 * Pure POSIX relative path resolution from a workspace document path.
 * Shared by Tauri desktop asset URLs and Web-preview fallback without coupling them.
 */
export function resolveRelativePath(
  docRelPath: string | null | undefined,
  target: string
): string {
  const clean = target.replace(/\\/g, "/").split("#")[0].split("?")[0];
  if (!docRelPath) return clean.replace(/^\.\//, "").replace(/^\/+/, "");
  if (clean.startsWith("/")) return clean.replace(/^\/+/, "");
  const baseParts = docRelPath.replace(/\\/g, "/").split("/").slice(0, -1);
  for (const seg of clean.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") baseParts.pop();
    else baseParts.push(seg);
  }
  return baseParts.join("/");
}
