import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";
import {
  checkAnchorsFallback,
  collectMacrosFallback,
  computeStructLayoutsFallback,
  evaluateMacroFallback,
  findInactiveRegionsFallback,
  findSymbolFallback,
} from "@/services/phase2Fallback";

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

describe("Flagship Showcase Project (examples/stm32-foc-motor-controller)", () => {
  const files = loadWorkspaceFiles(SHOWCASE_ROOT);
  const wsConfig = JSON.parse(files.get(".emde/workspace.json")!);
  const cliDefines: [string, string][] = (wsConfig.code.extraArgs as string[])
    .filter((a) => a.startsWith("-D"))
    .map((a) => {
      const rest = a.slice(2);
      const eq = rest.indexOf("=");
      return eq >= 0 ? [rest.slice(0, eq), rest.slice(eq + 1)] : [rest, "1"];
    });

  it("evaluates all nested firmware macros accurately", () => {
    const defs = collectMacrosFallback(files, cliDefines);

    expect(evaluateMacroFallback("TIM1_CR1_INIT", defs)?.numericValue).toBe(0x00a1);
    expect(evaluateMacroFallback("TIM1_BDTR_INIT", defs)?.numericValue).toBe(0x902a);
    expect(evaluateMacroFallback("FAULT_CRITICAL_MASK", defs)?.numericValue).toBe(0x0083);
    expect(evaluateMacroFallback("PWM_ARR_PERIOD", defs)?.numericValue).toBe(4200);
    expect(evaluateMacroFallback("AS5048A_ANGLE_MASK", defs)?.numericValue).toBe(0x3fff);
  });

  it("verifies synced and deliberately drifted source anchors across showcase docs", () => {
    const doc1 = files.get("docs/01-foc-architecture.md")!;
    const a1 = checkAnchorsFallback(files, doc1);
    expect(a1.length).toBe(2);
    expect(a1[0]).toMatchObject({ locatorValue: "FOC_StepCurrentLoop", status: "synced" });
    expect(a1[1]).toMatchObject({ locatorValue: "svpwm_sector_calc", status: "drifted" });
    expect(a1[1].diff?.added).toBeGreaterThan(0);

    const doc2 = files.get("docs/02-can-protocol-and-memory.md")!;
    const a2 = checkAnchorsFallback(files, doc2);
    expect(a2.length).toBe(1);
    expect(a2[0]).toMatchObject({ locatorValue: "CAN_PackTelemetry", status: "synced" });

    const doc3 = files.get("docs/03-bringup-and-proofread.md")!;
    const a3 = checkAnchorsFallback(files, doc3);
    expect(a3.length).toBe(1);
    expect(a3[0]).toMatchObject({ locatorValue: "spi_angle_decode", status: "drifted" });
  });

  it("detects inactive #else and #if 0 regions in foc_core.c", () => {
    const defs = collectMacrosFallback(files, cliDefines);
    const focCore = files.get("firmware/Core/Src/foc_core.c")!;
    const inactive = findInactiveRegionsFallback(focCore, defs);
    expect(inactive.length).toBe(2);
  });

  it("computes multi-ABI C struct layouts (32b vs 64b vs Pack(1)) and packed CAN frame", () => {
    const typesH = files.get("firmware/Core/Inc/foc_types.h")!;
    const arm32 = computeStructLayoutsFallback(typesH, { pointerBits: 32, endian: "little", pack: null });
    const x64 = computeStructLayoutsFallback(typesH, { pointerBits: 64, endian: "little", pack: null });
    const packed = computeStructLayoutsFallback(typesH, { pointerBits: 32, endian: "little", pack: 1 });

    const cfg32 = arm32.find((s) => s.name === "FocMotorConfig_t")!;
    const cfg64 = x64.find((s) => s.name === "FocMotorConfig_t")!;
    const cfgPack = packed.find((s) => s.name === "FocMotorConfig_t")!;
    expect(cfg32.paddingBytes).toBeGreaterThan(0);
    expect(cfg64.totalSize).toBeGreaterThan(cfg32.totalSize);
    expect(cfgPack.paddingBytes).toBe(0);

    const canFrame = arm32.find((s) => s.name === "CanTelemetryFrame_t")!;
    expect(canFrame.totalSize).toBe(8);
    expect(canFrame.paddingBytes).toBe(0);
    expect(canFrame.packedDetected).toBe(true);
  });

  it("resolves cross-file symbols and struct member jumps accurately", () => {
    const focCore = files.get("firmware/Core/Src/foc_core.c")!;
    expect(findSymbolFallback(files, "CAN_PackTelemetry", focCore)?.relPath).toBe(
      "firmware/Core/Src/can_proto.c"
    );
    expect(findSymbolFallback(files, "raw_angle", focCore)).toMatchObject({
      name: "MotorState_t.raw_angle",
      relPath: "firmware/Core/Inc/foc_types.h",
    });
    expect(findSymbolFallback(files, "pole_pairs", focCore)).toMatchObject({
      name: "FocMotorConfig_t.pole_pairs",
      relPath: "firmware/Core/Inc/foc_types.h",
    });
  });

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
    ]) {
      const raw = files.get(mdPath)!;
      const { doc, ctx } = parseMarkdownToDoc(raw);
      const out = serializeDocToMarkdown(doc, ctx);
      expect(out.replace(/\r\n/g, "\n")).toBe(raw.replace(/\r\n/g, "\n"));
    }
  });
});
