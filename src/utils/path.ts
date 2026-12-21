/**
 * Pure POSIX & Windows path utilities shared by workspace and external-file tabs.
 */
export function isAbsolutePath(path: string | null | undefined): boolean {
  if (!path) return false;
  return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("/") || path.startsWith("\\\\");
}

export function normalizePosixPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

export function resolveRelativePath(
  docRelPath: string | null | undefined,
  target: string
): string {
  const clean = target.replace(/\\/g, "/").split("#")[0].split("?")[0];
  if (!docRelPath) return clean.replace(/^\.\//, "").replace(/^\/+/, "");
  if (isAbsolutePath(clean)) return clean;
  if (clean.startsWith("/")) return clean.replace(/^\/+/, "");

  const normDoc = docRelPath.replace(/\\/g, "/");
  // Preserve Windows drive prefix (e.g. "C:") when resolving relative to an external absolute path
  const driveMatch = normDoc.match(/^([a-zA-Z]:)\/(.*)$/);
  if (driveMatch) {
    const drive = driveMatch[1];
    const baseParts = driveMatch[2].split("/").slice(0, -1);
    for (const seg of clean.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") baseParts.pop();
      else baseParts.push(seg);
    }
    return `${drive}/${baseParts.join("/")}`;
  }

  const baseParts = normDoc.split("/").slice(0, -1);
  for (const seg of clean.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") baseParts.pop();
    else baseParts.push(seg);
  }
  return baseParts.join("/");
}

/**
 * If `absFile` lives inside `workspaceRoot`, returns its workspace-relative POSIX path; otherwise null.
 */
export function toWorkspaceRelative(
  workspaceRoot: string | null | undefined,
  absFile: string
): string | null {
  if (!workspaceRoot) return null;
  const normRoot = normalizePosixPath(workspaceRoot);
  const normFile = normalizePosixPath(absFile);
  if (!normRoot) return null;
  const rootLower = normRoot.toLowerCase();
  const fileLower = normFile.toLowerCase();
  if (fileLower === rootLower) return "";
  const prefix = rootLower.endsWith("/") ? rootLower : `${rootLower}/`;
  if (fileLower.startsWith(prefix)) {
    return normFile.slice(prefix.length);
  }
  return null;
}
