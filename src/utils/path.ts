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
 * Compute a POSIX relative path from `fromFilePath` (e.g. `"docs/07-hw.md"`)
 * to `toFilePath` (e.g. `"datasheets/STM32F407.pdf"` -> `"../datasheets/STM32F407.pdf"`).
 * Falls back cleanly to normalized `toFilePath` when `fromFilePath` is absent or on another drive.
 */
export function computeRelativePath(
  fromFilePath: string | null | undefined,
  toFilePath: string
): string {
  const cleanTarget = normalizePosixPath(toFilePath.split("#")[0].split("?")[0]);
  if (!fromFilePath) return cleanTarget;
  const cleanFrom = normalizePosixPath(fromFilePath.split("#")[0].split("?")[0]);

  const fromDrive = cleanFrom.match(/^([a-zA-Z]:)\/(.*)$/);
  const toDrive = cleanTarget.match(/^([a-zA-Z]:)\/(.*)$/);
  if (fromDrive || toDrive) {
    if (!fromDrive || !toDrive || fromDrive[1].toLowerCase() !== toDrive[1].toLowerCase()) {
      return cleanTarget;
    }
    return computeRelativeSegments(fromDrive[2], toDrive[2]);
  }

  return computeRelativeSegments(cleanFrom.replace(/^\/+/, ""), cleanTarget.replace(/^\/+/, ""));
}

function computeRelativeSegments(fromRel: string, toRel: string): string {
  const fromDir = fromRel.split("/").filter(Boolean).slice(0, -1);
  const toParts = toRel.split("/").filter(Boolean);
  let common = 0;
  while (
    common < fromDir.length &&
    common < toParts.length &&
    fromDir[common].toLowerCase() === toParts[common].toLowerCase()
  ) {
    common++;
  }
  const up = Array(fromDir.length - common).fill("..");
  const rest = toParts.slice(common);
  const joined = [...up, ...rest].join("/");
  return joined || ".";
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
