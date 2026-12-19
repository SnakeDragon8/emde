---
title: STM32F4 UART DMA 驱动设计
version: 1.0
---

# STM32F4 UART DMA 驱动设计

这是固定样本工作区文档，可用于直接在 EMDE 桌面端打开验收。

## 1. 核心初始化代码

<!-- emde:src="firmware/Core/Src/uart.c" symbol="UART_Init" hash="8f3a1c2d" -->
```c
#include <stdint.h>

void UART_Init(uint32_t baud) {
    volatile uint32_t cr1 = 0x0000200C;
    volatile uint32_t mask = 0b10110010;
    if ((cr1 & mask) && baud == 115200) {
        cr1 |= 0x2000;
    }
}
```

## 2. 网页 AI 生成图表

```html live
<!doctype html>
<html>
<head><style>body{font-family:sans-serif;padding:12px;} .box{padding:10px;border:1px solid #94a3b8;border-radius:6px;}</style></head>
<body><div class="box">UART DMA 双缓冲离线渲染正常</div></body>
</html>
```
