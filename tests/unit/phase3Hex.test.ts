import { describe, expect, it } from "vitest";
import { getCodeBlockPlugin, listCodeBlockPlugins } from "@/codeblock/codeBlockPlugins";
import { rewriteHexBlockHeader } from "@/viewer";
import { resolveInspectorView } from "@/layout/inspector/panelRegistry";

describe("Phase 3.1 hex / hexdiff frontend contracts", () => {
  it("registers hex and hexdiff plugins in CodeBlockPluginRegistry", () => {
    const hex = getCodeBlockPlugin("hex");
    const hexdump = getCodeBlockPlugin("hexdump");
    const hexdiff = getCodeBlockPlugin("hexdiff");

    expect(hex).not.toBeNull();
    expect(hexdump).toBe(hex);
    expect(hexdiff).not.toBeNull();
    expect(hex?.defaultPreview({ language: "hex", info: "hex", live: false, hasContent: true })).toBe(true);
    expect(hex?.usesScrollPassthrough).toBe(true);
    expect(listCodeBlockPlugins().some((p) => p.id === "hex")).toBe(true);
    expect(listCodeBlockPlugins().some((p) => p.id === "hexdiff")).toBe(true);
  });

  it("rewrites # endian, # bind, and # verify headers cleanly without disturbing payload", () => {
    const original = [
      "# endian: le",
      "# fields: u16le head; u8 payload[2];",
      "AA 55 11 22",
    ].join("\n");

    const updated = rewriteHexBlockHeader(original, {
      endian: "big",
      verifyAlgorithm: "crc16-modbus",
      verifyRange: "0..-2",
      verifyTarget: "-2..",
    });

    expect(updated).toContain("# endian: be");
    expect(updated).toContain("# fields: u16le head; u8 payload[2];");
    expect(updated).toContain("# verify: crc16-modbus range=0..-2 target=-2..");
    expect(updated.endsWith("AA 55 11 22")).toBe(true);
  });

  it("routes activeTab='inspector' to selection inspector even when workbench tabs exist", () => {
    const view = resolveInspectorView({
      viewMode: "read",
      activeTab: "inspector",
      hasContext: true,
      hasStruct: true,
      hasReferences: false,
      proofreadCount: 0,
      selection: {
        kind: "hex",
        pos: 10,
        label: "CanTelemetryFrame_t",
        byteLength: 8,
      },
    });
    expect(view.mode).toBe("selection");
    expect(view.title).toBe("字节流解析");
    expect(view.visibleTabs.map((t) => t.id)).toEqual(["inspector", "context", "struct"]);
  });
});
