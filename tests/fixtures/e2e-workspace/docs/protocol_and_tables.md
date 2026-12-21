---
title: 协议帧与多语言测试样本
scope: UART / SPI / CAN
---

# 协议帧与多语言测试样本

> 在高负载通信场景下，建议将校验与解包分离，减少中断上下文停留时间。

## 1. 数学公式样本

经典滤波与采样关系：$y[n] = a \cdot x[n] + (1 - a) \cdot y[n-1]$，其中平滑系数 $a \in (0, 1)$。

$$
a^2 + b^2 = c^2, \qquad H(z) = \frac{a}{1 - (1 - a)z^{-1}}
$$

## 2. 总线通道分配表

| 通道 | 外设 | 速率 | 传输模式 | 备注 |
| --- | --- | --- | --- | --- |
| DMA2_S2 | USART1_RX | 115200 bps | 循环双缓冲 | IDLE 触发 |
| DMA2_S3 | SPI1_TX | 10.5 Mbps | 单次触发 | LCD 刷屏 |
| DMA1_S0 | I2C1_RX | 400 kHz | 正常模式 | IMU 采样 |

## 3. Python CRC16 校验脚本

```python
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
```

## 4. Rust 帧头定义

```rust
#[repr(C, packed)]
pub struct FrameHeader {
    pub sync: u16,   // 0xAA55
    pub length: u8,
    pub cmd_id: u8,
}
```
