import { describe, expect, it } from "vitest";
import {
  WAVEDROM_MIN_READABLE_SCALE,
  computeWaveDromDisplaySize,
  parseRelaxedWaveJson,
  renderWaveDromDiagram,
  renderWaveDromSvg,
} from "@/viewer/wavedrom/renderWaveDrom";
import { getCodeBlockPlugin } from "@/codeblock/codeBlockPlugins";

describe("Phase 3.4 WaveDrom Offline Renderer & Plugin", () => {
  it("parses relaxed WaveJSON with unquoted keys, single quotes, comments, and trailing commas", () => {
    const raw = `
      {
        // SPI timing
        signal: [
          { name: 'SCLK', wave: 'p.....' },
          /* MOSI payload */
          { name: "MOSI", wave: "x.3.4x", data: ["CMD", "VAL",] },
        ],
        head: { text: "SPI Read", tick: 0, },
      }
    `;
    const parsed = parseRelaxedWaveJson(raw);
    expect(parsed.signal).toHaveLength(2);
    expect(parsed.head?.text).toBe("SPI Read");
    expect(parsed.head?.tick).toBe(0);
  });

  it("renders signal waveform SVG with edge arrows, escaped XML, and theme CSS vars", () => {
    const svg = renderWaveDromSvg(`{
      signal: [
        { name: "CLK <1>", wave: "p......." },
        { name: "CS#",     wave: "10....1.", node: ".a....b." },
        { name: "DATA",    wave: "x.2345x.", data: ["A&B", "C", "D", "E"] }
      ],
      edge: ["a~>b t_hold"],
      head: { text: "SPI & Timing", tick: 0 },
      foot: { text: "168 MHz" }
    }`);
    expect(svg).toContain("<svg");
    expect(svg).toContain("CLK &lt;1&gt;");
    expect(svg).toContain("A&amp;B");
    expect(svg).toContain("t_hold");
    expect(svg).toContain("var(--emde-");
  });

  it("renders WaveDrom reg bitfield diagrams cleanly", () => {
    const svg = renderWaveDromSvg(`{
      reg: [
        { name: "EN", bits: 1 },
        { name: "MODE", bits: 3 },
        { bits: 4 },
        { name: "DIV", bits: 8 }
      ]
    }`);
    expect(svg).toContain("MODE");
    expect(svg).toContain("DIV");
    expect(svg).toContain("15");
  });

  it("throws a clear error for invalid WaveJSON without using eval", () => {
    expect(() => renderWaveDromSvg("{ signal: [ invalid")).toThrow();
  });

  it("registers wavedrom and wavejson interactive plugins", () => {
    expect(getCodeBlockPlugin("wavedrom")?.id).toBe("wavedrom");
    expect(getCodeBlockPlugin("wavejson")?.id).toBe("wavedrom");
  });

  it("stacks overlapping same-row edge dimensions into distinct non-colliding vertical lanes", () => {
    const pwmCode = `{
      signal: [
        { name: "输入PWM",  wave: "0.1...0..1...0..", node: "..a...b..c......" },
        { name: "CNT计数",  wave: "2.34567893456789", data: ["0","0","1","2","3","4","5","6","0","1","2","3","4","5","6"] },
        { name: "CCR1周期", wave: "x........4......", data: ["Period=7"] },
        { name: "CCR2脉宽", wave: "x.....5.........", data: ["High=4"] }
      ],
      edge: ["a~>b 高电平脉宽→CCR2", "a~>c 完整周期→CCR1"],
      head: { text: "PWM Input on CH1" }
    }`;
    const rendered = renderWaveDromDiagram(pwmCode);
    expect(rendered.plot).toBeDefined();
    expect(rendered.plot?.steps).toBe(16);
    expect(rendered.svg).toContain('class="emde-wd-cursor"');

    // Extract y coordinates of both edge labels — they must sit on distinct vertical lanes (>= 20px apart)
    const yMatches = [
      ...rendered.svg.matchAll(/<text x="[^"]+" y="(\d+(?:\.\d+)?)"[^>]*class="emde-wd-edge-lbl"/g),
    ].map((m) => Number(m[1]));
    expect(yMatches).toHaveLength(2);
    expect(Math.abs(yMatches[0] - yMatches[1])).toBeGreaterThanOrEqual(20);

    // Distinct idSuffix guarantees unique SVG defs IDs between inline view and Lightbox
    const lb = renderWaveDromDiagram(pwmCode, "lb");
    expect(lb.svg).toMatch(/id="emde-wd-hatch-[^"]+-lb"/);
    expect(rendered.svg).not.toMatch(/id="emde-wd-hatch-[^"]+-lb"/);
  });

  it("clamps wide WaveDrom diagrams at readable minimum scale instead of shrinking into ant-text", () => {
    const narrow = computeWaveDromDisplaySize(540, 210, 760);
    expect(narrow).toEqual({ width: 540, height: 210, scale: 1, scrollable: false });

    const wide = computeWaveDromDisplaySize(1120, 260, 760);
    expect(wide.scale).toBe(WAVEDROM_MIN_READABLE_SCALE);
    expect(wide.scrollable).toBe(true);
    expect(wide.width).toBe(Math.round(1120 * WAVEDROM_MIN_READABLE_SCALE));
  });
});
