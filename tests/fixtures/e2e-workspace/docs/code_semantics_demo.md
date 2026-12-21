---
title: 代码语义联动与工程分析
mcu: STM32F407VG
ide: Keil MDK (.uvprojx)
---

# 代码语义联动与工程分析

本页集中展示 EMDE Phase 2 的源码锚点漂移检测、宏展开求值、无效条件编译灰化与 C 结构体内存布局图。

## 1. 源码漂移检测与一键同步

下方代码块引用自 `firmware/Core/Src/uart.c` 中的 `UART_ComputeBrr`，当前文档快照已落后于磁盘源码（缺少四舍五入补偿），锚点条会自动出现漂移提示并支持一键对比同步：

<!-- emde:src="firmware/Core/Src/uart.c" symbol="UART_ComputeBrr" hash="11223344" -->
```c
uint32_t UART_ComputeBrr(uint32_t pclk_hz, uint32_t baud) {
    return pclk_hz / baud;
}
```

## 2. 宏展开求值、条件编译灰化与结构体布局

双击或选中 `USART_CR1_INIT` / `APB2_CLK_HZ` 可查看宏展开与计算值；`Ctrl+单击` 或右键「在侧栏查看定义」可在右侧上下文窗追踪源码；点击下方代码块可在右侧检查器查看 `UartFrameHeader_t` 精确字节偏移与对齐填充：

```c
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
```
