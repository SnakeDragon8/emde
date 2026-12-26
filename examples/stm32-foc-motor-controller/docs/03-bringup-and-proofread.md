---
title: 上板调试记录、寄存器位对照与校对模式体检样本
board: FOC-DRV-Rev2.1
engineer: Firmware Team
---

# 上板调试记录与工程校对样本

## 1. 硬件拓扑总览（双击图片打开 Lightbox 缩放审阅）

![STM32F407VG FOC 硬件拓扑](./assets/foc_hardware_topology.svg)

## 2. 上板验收核查清单（可直接在正文勾选）

- [x] 24 V 空载供电下示波器复测 `TIM1_CH1 / CH1N` 死区稳定为 `250 ns`（无上下桥直通）
- [x] `AS5048A` 10.5 MHz SPI1 连续采样 60 秒偶校验零出错
- [x] 注入 `54.5 V` 过压阶跃，`TIM1_BDTR.MOE` 在 200 ns 内硬关断并锁存 `FAULT_OVER_VOLTAGE`
- [ ] 48 V / 25 A 满载热像仪温升 30 分钟压测记录补齐
- [ ] 上位机 1 Mbps CAN 长时间双通道压测丢帧率复核

## 3. 关键寄存器与故障字位级对照（推荐：固定两个位视窗并排比对）

在下方代码中分别双击 `0x000000A1` 与 `0x0000902A`（或 `TIM1_CR1_INIT` / `TIM1_BDTR_INIT` / `FAULT_CRITICAL_MASK`），点击浮窗右上角 **图钉固定并拖动** 到空白处，即可同时并排对照多个寄存器的 32-bit 位图并交互式翻位测算新值：

```c
/* 实测上电寄存器快照（STM32F407VG @ 168 MHz） */
static const uint32_t TIM1_CR1_MEASURED  = 0x000000A1U; /* ARPE | CMS_CENTER1 | CEN */
static const uint32_t TIM1_BDTR_MEASURED = 0x0000902AU; /* MOE | BKE | DTG=42(250ns) */
static const uint32_t FAULT_LOG_SAMPLE   = 0b10000011U; /* WDG | OV | OC */
static const uint16_t ENCODER_RAW_SAMPLE = 0x3A7CU;     /* 14-bit 原始机械角 */
```

```reg
# svd: auto
TIM1->BDTR = 0x0000902A
```

```regdiff
# svd: auto
USART1->CR1
expect: 0x0000200C
actual: 0x0000000C
```

```wavedrom
{
  signal: [
    { name: "PWM_CLK",  wave: "p......." },
    { name: "TIM1_CH1", wave: "0.1..0.." , node: "..a..b.." },
    { name: "TIM1_CH1N",wave: "10...1.." },
    { name: "BKIN#",    wave: "1.....0." },
    { name: "PHASE_U",  wave: "2.3..2z.", data: ["LOW", "HIGH", "LOW"] }
  ],
  edge: ["a~>b T_on"],
  head: { text: "TIM1 PWM & BKIN Trip", tick: 0 },
  foot: { text: "DTG=42 (~250 ns @ 168 MHz)" }
}
```

实测 CAN 遥测原始字节流（`ID = 0x281`, `DLC = 8`）：

```text
12 03 E8 03 A0 1F F0 6B
12 85 00 00 A0 1F 2C 94
```

## 4. 工程「校对」模式体检区（刻意预置 2 类典型异常）

点击顶栏切换至 **「校对」** 视图，右侧校对面板会自动检出以下两项问题并支持单击直达对应行：

1. **失效本地引用检测**：参见待归档的 [二版功率板 BOM 清单](./missing_pcb_rev2_bom.md)（文件尚未提交，校对模式自动标红提醒）。
2. **编码器驱动锚点漂移检测**：下方 `region="spi_angle_decode"` 尚未同步固件中新增的 `AS5048A_EF_BIT` 故障标志判断。

<!-- emde:src="firmware/Core/Src/encoder_spi.c" region="spi_angle_decode" -->
```c
    uint16_t bits = raw_word;
    bits ^= bits >> 8U;
    bits ^= bits >> 4U;
    bits ^= bits >> 2U;
    bits ^= bits >> 1U;
    if (parity_ok != 0) {
        *parity_ok = (uint8_t)((bits & 1U) == 0U);
    }
    return (uint16_t)(raw_word & AS5048A_ANGLE_MASK);
```
