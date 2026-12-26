---
title: 硬件调试工作台样本
board: FOC-DRV-Rev2.1
svd: firmware/CMSIS/STM32F407.svd
---

# STM32F407VG 硬件调试记录

## 1. 硬件拓扑分层标注

![FOC 硬件拓扑](../.emde/annotations/foc_topology.annotated.png#emde-ann=foc_topology.emde.ann.json)

## 2. 外设初始化代码与寄存器定义

```c
static void FOC_EnablePeripherals(void) {
    TIM1->BDTR  |= (1U << 15) | (1U << 12) | 42U;
    USART1->CR1 |= (1U << 13) | (1U << 3) | (1U << 2);
    ADC1->CR2   |= (1U << 0);
}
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

### 自定义外设状态字（无 SVD 手工位域）

```reg
DRV8323_FAULT1 = 0x04A1
[10] FAULT: 任意故障总标志
[7]  VDS_OCP: 漏源过流保护
[5]  GDF: 栅极驱动故障
[0]  VDS_LC: C 相下桥过流
```

## 3. 参数区镜像与固件差异

### 3.1 参数镜像（16 KB 外部二进制）

```hex
# file: ../firmware/build/foc_param_v1.bin
# fields: u8 magic[4]; u16le ver; u16le speed_rpm; u16le iq_ma; q15le kp; u32le bdtr;
```

### 3.2 Flash 补丁地址对比（Intel HEX）

```hexdiff
# left: ../firmware/build/foc_patch_v1.hex
# right: ../firmware/build/foc_patch_v2.hex
```

### 3.3 诊断 TLV 帧

```hex
# fields: u8 sof; repeat { u8 tag; u8 len; u8 val[len]; }
5A 01 02 10 27 02 04 00 40 00 00
```

## 4. SPI 编码器与 PWM 时序

```wavedrom
{
  signal: [
    { name: "SPI1_SCK", wave: "p......." },
    { name: "SPI1_CS#", wave: "10.....1", node: ".a.....b" },
    { name: "MOSI",     wave: "x.3..x..", data: ["0xFFFF"] },
    { name: "MISO",     wave: "x..4.5.x", data: ["ANGLE", "PAR"] }
  ],
  edge: ["a~>b 16-bit frame"],
  head: { text: "AS5048A SPI1 Read", tick: 0 }
}
```
