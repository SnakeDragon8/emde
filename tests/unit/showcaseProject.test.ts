import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";

const SHOWCASE_ROOT = path.resolve(__dirname, "../../examples/stm32-foc-motor-controller");

function loadWorkspaceFiles(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "cache") continue;
        walk(full);
      } else {
        const rel = path.relative(root, full).replace(/\\/g, "/");
        out.set(rel, fs.readFileSync(full, "utf8"));
      }
    }
  };
  walk(root);
  return out;
}

describe("Flagship Showcase Project Markdown Roundtrip & Assets", () => {
  const files = loadWorkspaceFiles(SHOWCASE_ROOT);

  it("validates SVG assets, sidecar diagram files, and lossless Markdown roundtrip", () => {
    expect(files.has("docs/assets/foc_hardware_topology.svg")).toBe(true);
    expect(files.has(".emde/diagrams/sram_dma_map.emde.html")).toBe(true);
    expect(files.has(".emde/diagrams/sram_dma_map.svg")).toBe(true);
    expect(files.has("docs/missing_pcb_rev2_bom.md")).toBe(false);

    for (const mdPath of [
      "README.md",
      "docs/01-foc-architecture.md",
      "docs/02-can-protocol-and-memory.md",
      "docs/03-bringup-and-proofread.md",
      "docs/04-embedded-languages-and-sandbox.md",
      "docs/06-hardware-debug-workbench.md",
      "docs/07-hardware-eda-and-memmap.md",
    ]) {
      const raw = files.get(mdPath)!;
      const { doc, ctx } = parseMarkdownToDoc(raw);
      const out = serializeDocToMarkdown(doc, ctx);
      expect(out.replace(/\r\n/g, "\n")).toBe(raw.replace(/\r\n/g, "\n"));
    }
  });
});
