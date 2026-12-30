---
title: STM32F407 FOC 伺服驱动控制器（EMDE 全功能示范工程）
target: STM32F407VG · Cortex-M4F · 168 MHz
toolchain: Keil MDK (.uvprojx) / IAR (.ewp)
---

# STM32F407 FOC 伺服驱动控制器 · EMDE 示范工程

这是一个按真实嵌入式量产项目结构组织的 **EMDE 全功能展示工作区**，包含完整的 Keil/IAR 工程定义、跨文件 C 固件源码、Python/Rust 辅助脚本、矢量拓扑图与交互式侧车图表。

## 文档导航

1. [01 · 核心控制架构与 20 kHz FOC 电流环](./docs/01-foc-architecture.md) — **推荐首先体验**：YAML 元数据、LaTeX 公式、同步/漂移源码锚点、宏展开、条件编译灰化、位视窗、Mermaid 状态机、交互式 HTML Live 波形与一键抽离。
2. [02 · CAN 通信协议、结构体内存布局与多语言工具链](./docs/02-can-protocol-and-memory.md) — GFM 表格、32b/64b/Pack(1) 结构体字节图、已抽离侧车交互图、跨文件多级符号跳转与 Python/Rust/Bash/JSON 多语言代码块。
3. [03 · 上板调试记录与校对体检样本](./docs/03-bringup-and-proofread.md) — 矢量拓扑图 Lightbox 缩放、交互式核查清单、多浮窗固定拖动比对寄存器、校对模式失效链接与漂移体检。
4. [04 · 嵌入式多语言高亮与暗黑体验实验室](./docs/04-embedded-languages-and-sandbox.md) — 汇编（ARM/RISC-V）、链接脚本（LD/SCT）、CMake/Makefile、设备树（DTS）、Kconfig、Verilog、YAML/TOML/INI/Diff/TS/CSS 高亮折叠，以及暗黑模式白底 HTML/SVG 自动适配与全屏拖拽 Lightbox。
5. [05 · ASCII / Unicode 字符图极限压测样本](./docs/05-ascii-diagrams-stress-test.md) — 严格 2:1 中英字符框线图、无缝竖线衔接、多主题进度条块渲染与一键适应宽度/全屏预览。
6. [06 · 硬件调试工作台：报文、SVD 寄存器、分层标注与时序图](./docs/06-hardware-debug-workbench.md) — `hex` / `hexdiff` 协议解包与 CRC 校验、`reg` / `regdiff` 芯片活寄存器翻转、底图分层标注（`.emde.ann.json`）与 `WaveDrom` 时序图。
7. [07 · 硬件工程联动：内存分区、公式试算、PDF 切片与嘉立创 EDA](./docs/07-hardware-eda-and-memmap.md) — `memmap` Flash/RAM 地址栈、`calc` SI 单位滑块调参与断言校验、数据手册 PDF 局部切片工作台、嘉立创 `.epro2` 交互式原理图与软硬件引脚契约校对。

## EMDE 全功能快速体验指南

| 能力域 | 推荐体验路径 |
| --- | --- |
| **三态静默视图与双模编辑** | 顶栏切换 **专注写 / 深度读 / 校对**，以及 **源码 ↔ 所见** 往返保真编辑 |
| **源码锚点与漂移 Diff 同步** | 在 `01-foc-architecture.md` 第 3 节或右下角状态栏点击 **「漂移」**，查看行内 Diff 并一键同步（支持 `Ctrl+Z` 撤销） |
| **交互式位视窗与固定拖动** | 双击 `0x000000A1U` / `0x0000902AU` / `TIM1_CR1_INIT`，点击 bit 格实时翻位、点图钉固定或拖动并排对照、切标签页自动隔离 |
| **跨文件追踪与结构体视图** | 正文或代码块按住 `Ctrl` 单击 `motor->raw_angle` / `CAN_PackTelemetry` / `FOC_StepCurrentLoop`，在右侧上下文窗同屏查宏零闪烁、跨文件 `←/→` 回溯，并自动浮现「结构体布局」 |
| **多色 F8 变量追踪** | 代码块内光标落在 `motor` / `ccr_abc` 上按 `F8` 切换多色，`Shift+F8` 或右键高亮图标取消 |
| **离线 HTML 沙盒与侧车抽离** | 操作 `01` 文档第 5 节 TIM1 波形交互器并点击 **「抽离」**；在 `02` 文档第 3 节体验已抽离侧车图与 **「还原内联」** |
| **高效编辑与三态光标** | `Ctrl+K` 命令与工作区符号直达、`Ctrl+F / Ctrl+H` 查找替换、`/` 斜杠插入块、`Insert` 覆盖块光标与中/英/大写三色光标 |
