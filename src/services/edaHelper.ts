import { bridge } from "@/services/bridge";
import type { EdaComponent } from "@/types/emde";
import { computeRelativePath, resolveRelativePath } from "@/utils/path";

export interface ParsedEdaFragment {
  edaFile: string;
  doc: string | null;
  focus: string[];
}

/**
 * Parse `#emde-eda=<project.epro2>[&doc=<sheet>][&focus=U1,L1]` parameters cleanly.
 */
export function parseEdaFragmentParams(rawFragment: string | null | undefined): ParsedEdaFragment | null {
  if (!rawFragment) return null;
  const params = new Map<string, string>();
  for (const seg of rawFragment.split("&")) {
    const eq = seg.indexOf("=");
    if (eq > 0) {
      const k = seg.slice(0, eq).trim().toLowerCase();
      const v = decodeURIComponent(seg.slice(eq + 1).trim());
      if (v) params.set(k, v);
    }
  }
  const edaFile = params.get("emde-eda");
  if (!edaFile) return null;
  const doc = params.get("doc") ?? null;
  const focusRaw = params.get("focus") ?? "";
  const focus = focusRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { edaFile, doc, focus };
}

/**
 * Format a clean Markdown `#emde-eda=` image embed string with exact paths relative to `activeDocPath`.
 */
export function formatEdaEmbedMarkdownSrc(params: {
  activeDocPath: string | null | undefined;
  projectRelPath: string;
  sheetTitle?: string | null;
  focus?: string[];
}): { markdownSrc: string; alt: string } {
  const relEda = computeRelativePath(params.activeDocPath, params.projectRelPath);
  const fileName = params.projectRelPath.replace(/\\/g, "/").split("/").pop() || "schematic";
  const stem = fileName.replace(/\.(epro2|epro|enet)$/i, "") || "schematic";
  const safeStem = stem.replace(/[^A-Za-z0-9._-]+/g, "_");
  const fallbackRel = computeRelativePath(
    params.activeDocPath,
    `.emde/diagrams/${safeStem}.png`
  );
  const parts = [`emde-eda=${relEda}`];
  if (params.sheetTitle?.trim()) {
    parts.push(`doc=${encodeURIComponent(params.sheetTitle.trim())}`);
  }
  const cleanFocus = (params.focus ?? []).map((s) => s.trim()).filter(Boolean);
  if (cleanFocus.length > 0) {
    parts.push(`focus=${cleanFocus.map(encodeURIComponent).join(",")}`);
  }
  const alt = params.sheetTitle?.trim()
    ? `${stem} · ${params.sheetTitle.trim()}`
    : `${stem} 原理图`;
  return {
    markdownSrc: `${fallbackRel}#${parts.join("&")}`,
    alt,
  };
}

/**
 * Format a verified Markdown pin-mapping table for an EDA component that directly participates
 * in EMDE's Proofread HW-SW pin contract verification (`crates/emde-hw/src/eda/contract.rs`).
 */
export function formatComponentPinTableMarkdown(comp: EdaComponent): string {
  const connected = comp.pins.filter((p) => Boolean(p.netName && p.netName.trim()));
  const rows = connected.length > 0 ? connected : comp.pins;
  const lines = [
    "| 位号 | 引脚 | 网络 | 说明 |",
    "| --- | --- | --- | --- |",
  ];
  for (const p of rows) {
    const pinLabel = p.pinName && p.pinName !== p.pinNumber ? p.pinName : p.pinNumber;
    const netCell = p.netName ? `\`${p.netName}\`` : "NC";
    const noteCell =
      p.pinName && p.pinName !== p.pinNumber ? `Pin ${p.pinNumber}` : "";
    lines.push(`| \`${comp.designator}\` | \`${pinLabel}\` | ${netCell} | ${noteCell} |`);
  }
  return `${lines.join("\n")}\n`;
}

export interface EasyEdaDocumentInfo {
  nodeId: string;
  title: string;
  docType: string;
}

export interface EasyEdaExportResult {
  format: "png" | "svg";
  width: number;
  height: number;
  blob: Blob;
  dataURL: string;
}

export interface EasyEdaViewerApi {
  version: string;
  loadProject: (
    files: File[],
    options?: {
      projectId?: string;
      revision?: string;
      docTypes?: string[];
    }
  ) => Promise<unknown>;
  listDocuments: () => EasyEdaDocumentInfo[];
  open: (nodeId: string) => Promise<void>;
  selectByDesignators: (designators: string[]) => Promise<number> | number;
  clearSelection: () => void;
  setTheme: (theme: "light" | "dark") => void;
  setLang?: (lang: "zh" | "en") => void;
  setChrome?: (flags: Record<string, boolean>) => void;
  fit: () => void;
  exportImage: (options?: {
    nodeId?: string;
    format?: "png" | "svg";
    width?: number;
    height?: number;
    padding?: number;
    pixelRatio?: number;
  }) => Promise<EasyEdaExportResult>;
}

const MAX_EDA_READ_BYTES = 32 * 1024 * 1024; // 32 MiB ceiling
const CHUNK_SIZE = 2 * 1024 * 1024;

export async function loadLocalEdaBytes(
  currentDocPath: string | null,
  rawEdaPath: string
): Promise<{ bytes: Uint8Array; fileName: string; relPath: string }> {
  const candidates = Array.from(
    new Set([
      resolveRelativePath(currentDocPath, rawEdaPath),
      rawEdaPath.replace(/^\.\//, ""),
    ])
  ).filter(Boolean);

  let lastErr: unknown = null;
  for (const cand of candidates) {
    try {
      const info = await bridge.openBinarySource(cand);
      try {
        if (info.size > MAX_EDA_READ_BYTES) {
          throw new Error(`EDA 工程文件超过 32 MiB 限制（${info.size} B）`);
        }
        const total = info.size;
        const combined = new Uint8Array(total);
        let offset = 0;
        while (offset < total) {
          const len = Math.min(CHUNK_SIZE, total - offset);
          const chunk = await bridge.readBinarySlice(info.handle, offset, len);
          if (chunk.byteLength === 0) break;
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const fileName = info.relPath.split("/").pop() || cand.split("/").pop() || "project.epro2";
        return { bytes: combined, fileName, relPath: info.relPath };
      } finally {
        await bridge.closeBinarySource(info.handle).catch(() => {});
      }
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "无法读取 EDA 工程文件"));
}

/**
 * Load a local workspace `.epro2` / `.epro` archive into a browser `File` object via Rust's
 * sandboxed binary handle channel (zero network, works identically in Tauri & Playwright E2E).
 */
export async function loadLocalEdaAsFile(
  currentDocPath: string | null,
  rawEdaPath: string
): Promise<{ file: File; relPath: string }> {
  const { bytes, fileName, relPath } = await loadLocalEdaBytes(currentDocPath, rawEdaPath);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const file = new File([copy], fileName, { type: "application/zip" });
  return { file, relPath };
}
