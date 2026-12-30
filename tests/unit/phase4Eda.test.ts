import { describe, expect, it } from "vitest";
import { parseImageFragment, parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";
import {
  formatComponentPinTableMarkdown,
  formatEdaEmbedMarkdownSrc,
  parseEdaFragmentParams,
} from "@/services/edaHelper";

describe("Phase 4.3 EasyEDA embed & fragment contracts", () => {
  it("round-trips standalone #emde-eda= image blocks losslessly through diagram_embed", () => {
    const md =
      "![电源原理图切片](../.emde/diagrams/foc_power.png#emde-eda=hardware/foc_power.epro2&doc=SCH_Power&focus=U1,U2)\n";
    const { doc, ctx } = parseMarkdownToDoc(md);
    expect(doc.firstChild?.type.name).toBe("diagram_embed");
    expect(doc.firstChild?.attrs.src).toBe(
      "../.emde/diagrams/foc_power.png#emde-eda=hardware/foc_power.epro2&doc=SCH_Power&focus=U1,U2"
    );
    expect(serializeDocToMarkdown(doc, ctx)).toBe(md);
  });

  it("parses edaFile, doc, and focus designator list from #emde-eda fragment", () => {
    const route = parseImageFragment(
      "../.emde/diagrams/foc_power.png#emde-eda=hardware/foc_power.epro2&doc=SCH_Power&focus=U1,U2,R1"
    );
    expect(route.kind).toBe("eda");
    const parsed = parseEdaFragmentParams(route.rawFragment);
    expect(parsed).toEqual({
      edaFile: "hardware/foc_power.epro2",
      doc: "SCH_Power",
      focus: ["U1", "U2", "R1"],
    });
  });

  it("formats relative #emde-eda embed sources and contract-verifiable pin tables", () => {
    const embed = formatEdaEmbedMarkdownSrc({
      activeDocPath: "docs/07-hw.md",
      projectRelPath: "hardware/foc_power.epro2",
      sheetTitle: "SCH_Power",
      focus: ["U1", "U2"],
    });
    expect(embed.markdownSrc).toBe(
      "../.emde/diagrams/foc_power.png#emde-eda=../hardware/foc_power.epro2&doc=SCH_Power&focus=U1,U2"
    );
    expect(embed.alt).toContain("SCH_Power");

    const mdTable = formatComponentPinTableMarkdown({
      designator: "U1",
      value: "STM32F407VGT6",
      deviceName: "STM32F407VGT6",
      footprint: "LQFP-100",
      pins: [
        { pinNumber: "67", pinName: "PA8", netName: "PWM_UH" },
        { pinNumber: "51", pinName: "PB12", netName: "FOC_BKIN" },
        { pinNumber: "99", pinName: "NC", netName: null },
      ],
    });
    expect(mdTable).toContain("| 位号 | 引脚 | 网络 | 说明 |");
    expect(mdTable).toContain("| `U1` | `PA8` | `PWM_UH` | Pin 67 |");
    expect(mdTable).toContain("| `U1` | `PB12` | `FOC_BKIN` | Pin 51 |");
    expect(mdTable).not.toContain("Pin 99");
  });
});
