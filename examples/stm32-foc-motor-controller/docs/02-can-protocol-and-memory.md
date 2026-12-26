---
title: CAN 通信协议、结构体内存对齐与跨语言工具链
protocol: CAN 2.0B (1 Mbps)
abi: ARM Cortex-M4 (32-bit LE) / x64 Host
---

# CAN 通信协议、结构体内存布局与多语言工具链

## 1. CAN 2.0B 报文与总线分配表

| 报文 ID | 方向 | 周期 | 负载长度 | 核心数据结构 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `0x201` | 上位机 → 驱动器 | 事件 / 1 kHz | 8 B | `CAN_ParseCommand` | 力矩 $i_q^*$ 与模式切换 |
| `0x281` | 驱动器 → 上位机 | 1 kHz (DMA) | 8 B | `CanTelemetryFrame_t` | 实时电流、电角度、母线电压与 CRC-8 |
| `0x301` | 驱动器 → 上位机 | 异常触发 | 8 B | `FAULT_CRITICAL_MASK` | 硬件 BKIN / 过压 / 看门狗快照 |

## 2. 结构体 ABI 对齐与内存填充可视化

点击下方代码块右上角 **「布局」** 按钮（或按 `Ctrl` 点击文中的 `FocMotorConfig_t` / `MotorState_t` 跳转到头文件 `foc_types.h` 后切至「结构体布局」标签），即可在右侧工程分屏实时对比 **`32b`（Cortex-M4）**、**`64b`（上位机指针翻倍）** 与 **`Pack(1)`（零填充紧缩）** 下的每一字节偏移与 padding 空洞：

```c
#include "foc_types.h"

/* 1. 自然对齐结构体：含 1B/2B/4B 混排与指针，在 32b / 64b / Pack(1) 下差异直观 */
typedef struct {
    uint8_t   pole_pairs;
    uint16_t  phase_r_mohm;
    uint32_t  phase_l_uh;
    uint16_t  encoder_zero_offset;
    uint8_t   direction_inv;
    uint32_t  max_iq_ma;
    void     *hal_tim_handle;
} FocMotorConfig_t;

/* 2. 嵌套结构体示例：PidController_t 内嵌 FocLimits_t */
typedef struct {
    int32_t out_min_mv;
    int32_t out_max_mv;
} FocLimits_t;

typedef struct {
    int32_t     kp_q12;
    int32_t     ki_q12;
    int32_t     integrator;
    FocLimits_t limits;
    uint16_t    sample_us;
    uint8_t     anti_windup;
} PidController_t;

/* 3. CAN 线上 8 字节紧缩帧：自动识别 __attribute__((packed)) 实现 0B padding */
typedef struct __attribute__((packed)) {
    uint8_t  node_id;
    uint8_t  mode_and_flags;
    int16_t  iq_ma;
    uint16_t elec_angle;
    uint8_t  vbus_dv;
    uint8_t  crc8;
} CanTelemetryFrame_t;
```

## 3. STM32F407VG CCMRAM 与 SRAM1 DMA 分区（已抽离侧车交互图）

下图采用 EMDE 非侵入式 `#emde=` 侧车协议引用：在 EMDE 中自动加载 `.emde/diagrams/sram_dma_map.emde.html` 为可点击交互视图（支持顶栏「还原内联」），在 GitHub / Typora 等外部工具中则自动降级渲染 `.svg` 矢量图：

![STM32F407VG 内存分区](../.emde/diagrams/sram_dma_map.svg#emde=sram_dma_map.emde.html)

## 4. CAN 遥测帧与协议解析

### 4.1 `CanTelemetryFrame_t` 报文解包

```hex
# bind: struct CanTelemetryFrame_t (from: Core/Inc/foc_types.h, endian: le, packed: true)
# verify: crc8-can range=0..7 target=7..8
01 02 E8 03 00 40 F0 04
```

### 4.2 扩展协议帧（位域 + Q15 + CRC-16）

```hex
# fields: u16be head; u8 flags { 0..3 mode; 7 err; }; u8 len;
#   if mode == 2 { q15le gain; u8 payload[len - 2]; } else { u8 payload[len]; }
#   u16le crc;
# verify: crc16-modbus range=0..-2 target=-2.. endian=le
# endian: le
AA 55 82 04 00 40 11 22 AD 76
```

### 4.3 报文差异对比

```hexdiff
AA 55 01 02 03 04 05 06 07 08
---
AA 55 FF 01 02 03 04 05 06 09 08
```

## 5. CAN 打包实现

<!-- emde:src="firmware/Core/Src/can_proto.c" symbol="CAN_PackTelemetry" -->
```c
void CAN_PackTelemetry(const MotorState_t *motor, CanTelemetryFrame_t *out) {
    out->node_id        = (uint8_t)CAN_NODE_ID_DEFAULT;
    out->mode_and_flags = (uint8_t)((motor->mode & 0x0FU) | ((motor->fault_flags != 0U) ? 0x80U : 0x00U));
    out->iq_ma          = motor->iq_ma;
    out->elec_angle     = motor->elec_angle;
    out->vbus_dv        = (uint8_t)(motor->vbus_mv / 100U);
    out->crc8           = CAN_CalcCrc8((const uint8_t *)out, 7U);
}
```

## 6. 多语言工具链（Python / Rust / Bash / JSON）

### 6.1 Python 电流环阶跃与 CRC-8 验证

```python
def can_crc8(payload: bytes) -> int:
    crc = 0xFF
    for byte in payload:
        crc ^= byte
        for _ in range(8):
            if crc & 0x80:
                crc = ((crc << 1) ^ 0x31) & 0xFF
            else:
                crc = (crc << 1) & 0xFF
    return crc
```

### 6.2 Rust 上位机 `#[repr(C, packed)]` 解码器

```rust
#[repr(C, packed)]
#[derive(Debug, Clone, Copy)]
pub struct CanTelemetryFrame {
    pub node_id: u8,
    pub mode_and_flags: u8,
    pub iq_ma: i16,
    pub elec_angle: u16,
    pub vbus_dv: u8,
    pub crc8: u8,
}
```

### 6.3 OpenOCD 烧录与 SWD 诊断命令

```bash
openocd -f interface/stlink.cfg -f target/stm32f4x.cfg \
  -c "program build/foc_drive.elf verify reset exit"
```

```json
{
  "canIdTelemetry": "0x281",
  "telemetryRateHz": 1000,
  "busVoltageMaxMv": 54000
}
```
