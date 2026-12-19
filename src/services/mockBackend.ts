import type {
  F8HighlightEntry,
  HistoryEntry,
  ProofreadIssue,
  TreeNode,
  WorkspaceDiscovery,
  WorkspaceFsEvent,
} from "@/types/emde";
import { checkAnchorsFallback, shortHash } from "./phase2Fallback";

const DEMO_UART_DOC = `---
title: STM32F4 UART DMA 双缓冲设计
mcu: STM32F407VG
rev: v1.2
---

# STM32F4 UART DMA 双缓冲设计

在高速串口不定长接收场景下，单纯依赖单字节接收中断在 115200 bps 以上容易引入频繁上下文切换。本方案结合 **DMA 循环模式**、**半满/全满中断（HT/TC）** 与 **USART IDLE 空闲中断**，将单次解析开销控制在 4 us 以内。

## 1. 波特率分频计算

USART 16 倍过采样模式下的波特率关系如下：

$$
\\text{BaudRate} = \\frac{f_{\\text{PCLK2}}}{16 \\times \\text{USARTDIV}}
$$

当 APB2 时钟 $f_{\\text{PCLK2}} = 84 \\text{ MHz}$、目标波特率 $115200 \\text{ bps}$ 时，$\\text{USARTDIV} \\approx 45.5729$，对应 \`BRR = 0x02D9\`。

## 2. 驱动初始化与寄存器配置

<!-- emde:src="firmware/Core/Src/uart.c" lines="1-17" hash="8f3a1c2d" -->
\`\`\`c
#include <stdint.h>

typedef struct {
    uint32_t baudrate;
    uint16_t rx_buf_size;
    uint8_t  flags;
} UartConfig_t;

void UART_Init(UartConfig_t *huart) {
    uint32_t cr1  = 0x0000200C;
    uint32_t mask = 0b10110010;
    huart->baudrate = 115200;
    huart->rx_buf_size = 512;
    if ((cr1 & mask) != 0) {
        huart->flags = 0x41;
    }
}
\`\`\`

## 3. 接收中断状态流转

\`\`\`mermaid
flowchart LR
    IDLE[空闲态] --> RX_HALF[半满中断 HT]
    RX_HALF --> PARSE_A[解析前半区]
    RX_HALF --> RX_FULL[全满中断 TC]
    RX_FULL --> PARSE_B[解析后半区]
    PARSE_B --> IDLE
\`\`\`

## 4. SRAM 环形缓冲分区

\`\`\`html live
<!doctype html>
<html>
<head>
<style>
  body { margin: 0; padding: 14px 16px; font-family: var(--emde-font-sans, system-ui); background: var(--emde-bg); color: var(--emde-fg); }
  .head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 10px; }
  .title { font-size: 13px; font-weight: 600; }
  .addr { font-family: var(--emde-font-mono, monospace); font-size: 12px; color: var(--emde-muted); }
  .bar { display: flex; gap: 6px; }
  .seg { flex: 1; padding: 11px 8px; border-radius: 7px; text-align: center; font-size: 12.5px; font-weight: 600; cursor: pointer; border: 1px solid transparent; transition: transform .12s, border-color .12s; }
  .seg:hover { transform: translateY(-1px); border-color: var(--emde-accent); }
  .s1 { background: rgba(59,130,246,0.14); color: #2563eb; }
  .s2 { background: rgba(16,185,129,0.14); color: #059669; }
  .s3 { background: rgba(245,158,11,0.16); color: #b45309; }
  #detail { margin-top: 10px; font-family: var(--emde-font-mono, monospace); font-size: 12px; color: var(--emde-muted); }
</style>
</head>
<body>
  <div class="head">
    <span class="title">SRAM1 DMA Ring Buffer</span>
    <span class="addr">0x2000_0000 · 1088 B</span>
  </div>
  <div class="bar">
    <div class="seg s1" onclick="pick('Buffer A · 0x20000000 .. 0x200001FF (512 B)')">Buffer A · 512B</div>
    <div class="seg s2" onclick="pick('Buffer B · 0x20000200 .. 0x200003FF (512 B)')">Buffer B · 512B</div>
    <div class="seg s3" onclick="pick('DMA Descriptor · 0x20000400 .. 0x2000043F (64 B)')">Desc · 64B</div>
  </div>
  <div id="detail">Buffer A · 0x20000000 .. 0x200001FF (512 B)</div>
  <script>
    function pick(msg) { document.getElementById('detail').textContent = msg; }
  </script>
</body>
</html>
\`\`\`

## 5. 上板验证项

- [x] 115200 bps 连续压测 10 分钟零丢帧
- [x] DMA 半满与空闲中断临界区无竞态
- [ ] 921600 bps 满载下示波器复测中断延迟
`;

const DEMO_README_DOC = `# 硬件与固件笔记

本仓库用于归档 STM32F4 平台的外设驱动设计与总线分配记录。

| 通道 | 外设 | 速率 | 备注 |
| --- | --- | --- | --- |
| DMA2_S2 | USART1_RX | 115200 bps | 循环双缓冲 |
| DMA2_S3 | SPI1_TX | 10.5 Mbps | 屏幕刷新 |
| DMA1_S0 | I2C1_RX | 400 kHz | 传感器轮询 |
`;

const DEMO_UART_H = `#ifndef EMDE_SAMPLE_UART_H
#define EMDE_SAMPLE_UART_H

#include <stdint.h>

#define APB2_CLK_HZ        84000000U
#define UART_DEFAULT_BAUD  115200U
#define USART_CR1_UE       (1U << 13)
#define USART_CR1_TE       (1U << 3)
#define USART_CR1_RE       (1U << 2)
#define USART_CR1_INIT     (USART_CR1_UE | USART_CR1_TE | USART_CR1_RE)
#define UART_DMA_BUF_SIZE  512U

typedef struct {
    uint32_t baudrate;
    uint16_t rx_buf_size;
    uint8_t  flags;
} UartConfig_t;

typedef struct {
    uint16_t sync_word;
    uint8_t  cmd_id;
    uint8_t  payload_len;
    uint32_t timestamp_us;
    uint16_t crc16;
} UartFrameHeader_t;

uint32_t UART_ComputeBrr(uint32_t pclk_hz, uint32_t baud);

typedef enum {
    UART_MODE_POLL = 0,
    UART_MODE_IT = 1,
    UART_MODE_DMA = 2,
} UartMode_t;

#endif /* EMDE_SAMPLE_UART_H */
`;

const DEMO_UART_C = `#include <stdint.h>

typedef struct {
    uint32_t baudrate;
    uint16_t rx_buf_size;
    uint8_t  flags;
} UartConfig_t;

void UART_Init(UartConfig_t *huart) {
    uint32_t cr1  = 0x0000200C;
    uint32_t mask = 0b10110010;
    huart->baudrate = 115200;
    huart->rx_buf_size = 512;
    if ((cr1 & mask) != 0) {
        huart->flags = 0x41;
    }
}

uint32_t UART_ComputeBrr(uint32_t pclk_hz, uint32_t baud) {
    // emde:region uart_baud_calc
    uint32_t div_x16 = (pclk_hz + (baud / 2U)) / baud;
    return div_x16;
    // emde:endregion
}
`;

const DEMO_SEMANTICS_DOC = `---
title: 代码语义联动与工程分析
mcu: STM32F407VG
ide: Keil MDK (.uvprojx)
---

# 代码语义联动与工程分析

本页集中展示 EMDE Phase 2 的源码锚点漂移检测、宏展开求值、无效条件编译灰化与 C 结构体内存布局图。

## 1. 源码漂移检测与一键同步

下方代码块引用自 \`firmware/Core/Src/uart.c\` 中的 \`UART_ComputeBrr\`，当前文档快照已落后于磁盘源码（缺少四舍五入补偿），锚点条会自动出现漂移提示并支持一键对比同步：

<!-- emde:src="firmware/Core/Src/uart.c" symbol="UART_ComputeBrr" hash="11223344" -->
\`\`\`c
uint32_t UART_ComputeBrr(uint32_t pclk_hz, uint32_t baud) {
    return pclk_hz / baud;
}
\`\`\`

## 2. 宏展开求值、条件编译灰化与结构体布局

双击或选中 \`USART_CR1_INIT\` / \`APB2_CLK_HZ\` 可查看宏展开与计算值；\`Ctrl+单击\` 或右键「在侧栏查看定义」可在右侧上下文窗追踪源码；点击下方代码块可在右侧检查器查看 \`UartFrameHeader_t\` 精确字节偏移与对齐填充：

\`\`\`c
#include "uart.h"

typedef struct {
    uint16_t sync_word;
    uint8_t  cmd_id;
    uint8_t  payload_len;
    uint32_t timestamp_us;
    uint16_t crc16;
} UartFrameHeader_t;

void UART_ApplyMode(UartConfig_t *cfg) {
    uint32_t cr1 = USART_CR1_INIT;
    uint32_t brr = UART_ComputeBrr(APB2_CLK_HZ, UART_DEFAULT_BAUD);
#ifdef USE_HAL_DRIVER
    cfg->baudrate = UART_DEFAULT_BAUD;
#else
    cfg->baudrate = 9600;
#endif
#if 0
    // 已废弃的阻塞轮询模式（自动灰化）
    cfg->flags = 0xFF;
#endif
    (void)cr1;
    (void)brr;
}
\`\`\`
`;

const DEMO_UVPROJX = `<?xml version="1.0" encoding="UTF-8"?>
<Project>
  <Targets><Target>
    <TargetName>STM32F407_UART_DMA</TargetName>
    <TargetOption>
      <TargetCommonOption><Device>STM32F407VGTx</Device></TargetCommonOption>
      <TargetArmAds><Cads><VariousControls>
        <Define>USE_HAL_DRIVER, STM32F407xx, UART_DMA_ENABLE=1</Define>
        <IncludePath>../Core/Inc</IncludePath>
      </VariousControls></Cads></TargetArmAds>
    </TargetOption>
    <Groups><Group><Files>
      <File><FilePath>../Core/Src/uart.c</FilePath></File>
    </Files></Group></Groups>
  </Target></Targets>
</Project>`;

const DEMO_PROTOCOL_DOC = `---
title: 协议帧与多语言测试样本
scope: UART / SPI / CAN
---

# 协议帧与多语言测试样本

> 在高负载通信场景下，建议将校验与解包分离，减少中断上下文停留时间。

## 1. 数学公式样本

经典滤波与采样关系：$y[n] = a \\cdot x[n] + (1 - a) \\cdot y[n-1]$，其中平滑系数 $a \\in (0, 1)$。

$$
a^2 + b^2 = c^2, \\qquad H(z) = \\frac{a}{1 - (1 - a)z^{-1}}
$$

## 2. 总线通道分配表

| 通道 | 外设 | 速率 | 传输模式 | 备注 |
| --- | --- | --- | --- | --- |
| DMA2_S2 | USART1_RX | 115200 bps | 循环双缓冲 | IDLE 触发 |
| DMA2_S3 | SPI1_TX | 10.5 Mbps | 单次触发 | LCD 刷屏 |
| DMA1_S0 | I2C1_RX | 400 kHz | 正常模式 | IMU 采样 |

## 3. Python CRC16 校验脚本

\`\`\`python
def crc16_modbus(payload: bytes) -> int:
    # MODBUS RTU 多项式 0xA001
    crc = 0xFFFF
    for byte in payload:
        crc ^= byte
        for _ in range(8):
            if crc & 0x0001:
                crc = (crc >> 1) ^ 0xA001
            else:
                crc >>= 1
    return crc
\`\`\`

## 4. Rust 帧头定义

\`\`\`rust
#[repr(C, packed)]
pub struct FrameHeader {
    pub sync: u16,   // 0xAA55
    pub length: u8,
    pub cmd_id: u8,
}
\`\`\`
`;

const DEMO_PROOFREAD_DOC = `---
title: 工程校对测试用例
---

# 工程校对测试用例

本文件刻意包含三类待校对项（切至顶部“校对”视图可逐条点击跳转定位）：

## 1. 失效的本地图片引用（Error）

![示波器抓包缺失](./assets/missing_waveform.png)

## 2. 缺失的本地源码锚点（Warning）

<!-- emde:src="firmware/Core/Src/spi_missing.c" symbol="SPI1_Init" hash="1a2b3c4d" -->
\`\`\`c
void SPI1_Init(void) {
    uint32_t cr1 = 0x0344;
    (void)cr1;
}
\`\`\`

## 3. 超过 80 行的内联 HTML（Info，可点“抽离”再点“还原内联”）

\`\`\`html live
<!doctype html>
<html>
<head>
<style>
  body { margin: 0; padding: 14px; font-family: var(--emde-font-sans, sans-serif); background: var(--emde-bg); color: var(--emde-fg); }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; font-family: var(--emde-font-mono, monospace); font-size: 12px; }
  .cell { padding: 6px 8px; border-radius: 5px; border: 1px solid var(--emde-border); background: var(--emde-surface); }
</style>
</head>
<body>
  <div class="grid">
${Array.from({ length: 76 }, (_, i) => `    <div class="cell">REG_${i.toString().padStart(2, "0")} · 0x${(i * 4).toString(16).padStart(2, "0").toUpperCase()}</div>`).join("\n")}
  </div>
</body>
</html>
\`\`\`
`;

export const DEMO_WORKSPACE_JSON = JSON.stringify(
  {
    schemaVersion: "1.0",
    projectRoot: "./firmware",
    code: {
      ideProject: "./firmware/MDK-ARM/demo.uvprojx",
      extraArgs: ["-DUSE_HAL_DRIVER", "-DUART_DMA_ENABLE=1"],
      defaultHeaders: ["Core/Inc/uart.h"],
    },
    hardware: {
      svdPaths: ["./firmware/CMSIS/STM32F407.svd"],
      defaultAbi: { pointerBits: 32, endian: "little" },
    },
  },
  null,
  2
);

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

// Browser-mode in-memory virtual workspace for Vite dev & Playwright automated E2E
class MockWorkspaceBackend {
  root = "/demo-workspace";
  files = new Map<string, string>([
    ["docs/uart_design.md", DEMO_UART_DOC],
    ["docs/code_semantics_demo.md", DEMO_SEMANTICS_DOC],
    ["docs/protocol_and_tables.md", DEMO_PROTOCOL_DOC],
    ["docs/proofread_cases.md", DEMO_PROOFREAD_DOC],
    ["firmware/Core/Inc/uart.h", DEMO_UART_H],
    ["firmware/Core/Src/uart.c", DEMO_UART_C],
    ["firmware/MDK-ARM/demo.uvprojx", DEMO_UVPROJX],
    ["README.md", DEMO_README_DOC],
    [".emde/workspace.json", DEMO_WORKSPACE_JSON],
  ]);
  private readonly originalDocs = new Map(this.files);

  constructor() {
    try {
      const edits = JSON.parse(localStorage.getItem("emde:demo-edits") ?? "{}");
      for (const [path, text] of Object.entries(edits)) {
        if (text === null) this.files.delete(path);
        else if (typeof text === "string") this.files.set(path, text);
      }
    } catch { /* Preview storage is optional. */ }
  }

  saveDocuments() {
    const edits = new Map<string, string | null>();
    for (const path of this.originalDocs.keys()) if (!this.files.has(path)) edits.set(path, null);
    for (const [path, text] of this.files) {
      if (text !== this.originalDocs.get(path)) edits.set(path, text);
    }
    try {
      localStorage.setItem("emde:demo-edits", JSON.stringify(Object.fromEntries(edits)));
    } catch { /* Keep the in-memory preview usable if storage is full. */ }
  }

  binaryAssets = new Map<string, string>(); // relPath -> dataURL
  dirs = new Set<string>();
  mtimes = new Map<string, number>();
  f8Store = new Map<string, F8HighlightEntry[]>();
  snapshots = new Map<string, Array<{ entry: HistoryEntry; content: string }>>();
  fsListeners = new Set<(ev: WorkspaceFsEvent) => void>();

  recordSnapshot(docKey: string, content: string, reason: string): HistoryEntry | null {
    const hash = shortHash(content);
    const list = this.snapshots.get(docKey) ?? [];
    if (list[0]?.entry.contentHash === hash) return null;
    const now = new Date();
    const id = `${now.toISOString().replace(/[:.]/g, "")}-${hash}`;
    const preview =
      content
        .split(/\r?\n/)
        .find((l) => l.trim() && l.trim() !== "---")
        ?.slice(0, 72) || "";
    const entry: HistoryEntry = {
      id,
      docKey,
      timestamp: now.toISOString(),
      reason,
      sizeBytes: content.length,
      lineCount: content.split(/\r?\n/).length,
      contentHash: hash,
      preview,
    };
    list.unshift({ entry, content });
    if (list.length > 30) list.length = 30;
    this.snapshots.set(docKey, list);
    return entry;
  }

  emitFsChange(ev: WorkspaceFsEvent) {
    for (const fn of this.fsListeners) fn(ev);
  }

  /** Helper exposed on window in web mode for automated external-change / drift E2E tests */
  simulateExternalWrite(relPath: string, content: string) {
    this.files.set(relPath, content);
    this.mtimes.set(relPath, Date.now());
    const isDoc = /\.md$/i.test(relPath);
    this.emitFsChange({
      docPaths: isDoc ? [relPath] : [],
      sourcePaths: isDoc ? [] : [relPath],
      configChanged: relPath.endsWith("workspace.json"),
    });
  }

  getDiscovery(): WorkspaceDiscovery {
    const raw = this.files.get(".emde/workspace.json");
    return {
      workspaceRoot: this.root,
      configPath: raw ? `${this.root}/.emde/workspace.json` : null,
      hasConfig: Boolean(raw),
      config: raw ? JSON.parse(raw) : { schemaVersion: "1.0" },
    };
  }

  listTree(): TreeNode[] {
    const rootChildren: TreeNode[] = [];
    const dirMap = new Map<string, TreeNode>();

    const ensureDir = (dirPath: string): TreeNode => {
      const existing = dirMap.get(dirPath);
      if (existing) return existing;
      const parts = dirPath.split("/");
      const name = parts[parts.length - 1];
      const node: TreeNode = {
        name,
        path: `${this.root}/${dirPath}`,
        relPath: dirPath,
        isDir: true,
        children: [],
      };
      dirMap.set(dirPath, node);
      if (parts.length === 1) {
        rootChildren.push(node);
      } else {
        const parent = ensureDir(parts.slice(0, -1).join("/"));
        parent.children.push(node);
      }
      return node;
    };

    for (const emptyDir of Array.from(this.dirs).sort()) {
      ensureDir(emptyDir);
    }

    for (const relPath of Array.from(this.files.keys()).sort()) {
      if (relPath.startsWith(".emde/cache/")) continue;
      const parts = relPath.split("/");
      const name = parts[parts.length - 1];
      const fileNode: TreeNode = {
        name,
        path: `${this.root}/${relPath}`,
        relPath,
        isDir: false,
        children: [],
      };
      if (parts.length === 1) {
        rootChildren.push(fileNode);
      } else {
        const parent = ensureDir(parts.slice(0, -1).join("/"));
        parent.children.push(fileNode);
      }
    }

    const sortNodes = (nodes: TreeNode[]) => {
      nodes.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      nodes.forEach((n) => sortNodes(n.children));
    };
    sortNodes(rootChildren);
    return rootChildren;
  }

  resolveRelative(docRelPath: string | null | undefined, target: string): string {
    const clean = target.replace(/\\/g, "/").split("#")[0].split("?")[0];
    if (!docRelPath) return clean.replace(/^\.\//, "");
    const baseParts = docRelPath.replace(/\\/g, "/").split("/").slice(0, -1);
    for (const seg of clean.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") baseParts.pop();
      else baseParts.push(seg);
    }
    return baseParts.join("/");
  }

  relativeFrom(docRelPath: string | null | undefined, targetRel: string): string {
    const fromParts = docRelPath ? docRelPath.split("/").slice(0, -1) : [];
    const toParts = targetRel.split("/");
    let common = 0;
    while (
      common < fromParts.length &&
      common < toParts.length &&
      fromParts[common] === toParts[common]
    ) {
      common++;
    }
    const ups = Array(fromParts.length - common).fill("..");
    return [...ups, ...toParts.slice(common)].join("/");
  }

  proofread(docRelPath: string | null | undefined, markdown: string): ProofreadIssue[] {
    const issues: ProofreadIssue[] = [];
    const lines = markdown.split(/\r?\n/);
    let inFence: { char: string; len: number; lang: string; startLine: number } | null = null;
    const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    const fenceRe = /^(\s*)(`{3,}|~{3,})(.*)$/;

    lines.forEach((line, idx) => {
      const lineNo = idx + 1;
      if (inFence) {
        const trimmed = line.trim();
        if (
          trimmed.length >= inFence.len &&
          [...trimmed].every((c) => c === inFence!.char)
        ) {
          const count = Math.max(0, lineNo - (inFence.startLine + 1));
          if ((inFence.lang === "html" || inFence.lang === "svg") && count > 80) {
            issues.push({
              id: `large-html-${inFence.startLine}`,
              severity: "info",
              category: "large_html",
              line: inFence.startLine,
              title: `内联 ${inFence.lang} 块超过 80 行（${count} 行）`,
              detail: "建议抽离至 .emde/diagrams/ 侧车文件以保持 Markdown 文档整洁。",
            });
          }
          inFence = null;
        }
        return;
      }

      const fm = line.match(fenceRe);
      if (fm) {
        const fenceStr = fm[2];
        const info = fm[3].trim();
        const lang = (info.split(/\s+/)[0] || "").toLowerCase();
        inFence = { char: fenceStr[0], len: fenceStr.length, lang, startLine: lineNo };
        return;
      }

      // Anchor existence & drift handled below via checkAnchorsFallback

      let m: RegExpExecArray | null;
      linkRe.lastIndex = 0;
      while ((m = linkRe.exec(line)) !== null) {
        const rawTarget = m[1];
        if (
          rawTarget.startsWith("http://") ||
          rawTarget.startsWith("https://") ||
          rawTarget.startsWith("mailto:") ||
          rawTarget.startsWith("#") ||
          rawTarget.startsWith("data:")
        ) {
          continue;
        }
        const resolved = this.resolveRelative(docRelPath, rawTarget);
        if (!this.files.has(resolved) && !this.binaryAssets.has(resolved)) {
          issues.push({
            id: `broken-link-${lineNo}-${resolved}`,
            severity: "error",
            category: "broken_link",
            line: lineNo,
            title: `失效本地引用：${rawTarget.split("#")[0]}`,
            detail: `在第 ${lineNo} 行引用的目标文件在当前工作区中不存在。`,
          });
        }
      }
    });

    // Phase 2 live anchor drift & missing anchor checks in Proofread mode
    const anchors = checkAnchorsFallback(this.files, markdown);
    for (const a of anchors) {
      if (a.status === "missing_file") {
        issues.push({
          id: `src-missing-${a.anchorLine}`,
          severity: "warning",
          category: "source_anchor",
          line: a.anchorLine,
          title: `源码锚点文件不存在：${a.src}`,
          detail: "请检查 workspace.json 中的 projectRoot 或源码相对路径。",
        });
      } else if (a.status === "missing_anchor") {
        issues.push({
          id: `anchor-missing-${a.anchorLine}`,
          severity: "warning",
          category: "source_anchor",
          line: a.anchorLine,
          title: `未在 ${a.src} 中找到锚点 ${a.locatorLabel}`,
          detail: "符号或 region 可能已被重命名或删除。",
        });
      } else if (a.status === "drifted") {
        const stats = a.diff ? `+${a.diff.added} / -${a.diff.removed} 行` : "";
        issues.push({
          id: `src-drift-${a.anchorLine}`,
          severity: "warning",
          category: "source_drift",
          line: a.anchorLine,
          title: `源码已漂移：${a.locatorLabel} (${stats})`,
          detail: `${a.src} 磁盘源码与文档快照不一致，可在代码块顶栏一键对比并同步。`,
        });
      }
    }

    issues.sort((x, y) => x.line - y.line);
    return issues;
  }
}

export const mockBackend = new MockWorkspaceBackend();

// Expose non-production test hook in browser preview so Playwright can trigger external edits cleanly
if (typeof window !== "undefined" && !isTauriRuntime()) {
  (window as unknown as Record<string, unknown>).__EMDE_MOCK__ = mockBackend;
}
