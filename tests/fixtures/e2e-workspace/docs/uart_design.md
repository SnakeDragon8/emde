---
title: STM32F4 UART DMA 双缓冲设计
mcu: STM32F407VG
rev: v1.2
---

# STM32F4 UART DMA 双缓冲设计

在高速串口不定长接收场景下，单纯依赖单字节接收中断在 115200 bps 以上容易引入频繁上下文切换。本方案结合 **DMA 循环模式**、**半满/全满中断（HT/TC）** 与 **USART IDLE 空闲中断**，将单次解析开销控制在 4 us 以内。

## 1. 波特率分频计算

USART 16 倍过采样模式下的波特率关系如下：

$$
\text{BaudRate} = \frac{f_{\text{PCLK2}}}{16 \times \text{USARTDIV}}
$$

当 APB2 时钟 $f_{\text{PCLK2}} = 84 \text{ MHz}$、目标波特率 $115200 \text{ bps}$ 时，$\text{USARTDIV} \approx 45.5729$，对应 `BRR = 0x02D9`。

## 2. 驱动初始化与寄存器配置

<!-- emde:src="firmware/Core/Src/uart.c" lines="1-17" hash="8f3a1c2d" -->
```c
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
```

## 3. 接收中断状态流转

```mermaid
flowchart LR
    IDLE[空闲态] --> RX_HALF[半满中断 HT]
    RX_HALF --> PARSE_A[解析前半区]
    RX_HALF --> RX_FULL[全满中断 TC]
    RX_FULL --> PARSE_B[解析后半区]
    PARSE_B --> IDLE
```

## 4. SRAM 环形缓冲分区

```html live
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
```

## 5. 上板验证项

- [x] 115200 bps 连续压测 10 分钟零丢帧
- [x] DMA 半满与空闲中断临界区无竞态
- [ ] 921600 bps 满载下示波器复测中断延迟
