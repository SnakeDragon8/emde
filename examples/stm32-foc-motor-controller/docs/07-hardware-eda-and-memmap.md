# 07 · 硬件原理图、Datasheet 切片与内存分区（Phase 4 综合演示）

本章节演示 EMDE Phase 4 的软硬件协同文档能力：Flash/RAM 内存分区校验、工程参数实时计算、Datasheet PDF 矩形切片、嘉立创 EDA（`.epro2` / `.enet`）离线嵌入与软硬件引脚契约校对，以及全局 `Ctrl+K` 跨维度检索。

---

## 1. Flash 分区规划（`memmap`）

```memmap
title: STM32F407VGT6 内部 Flash 双槽 OTA 分区
bank: Flash
origin: 0x08000000
total: 512K
regions:
  - { name: "Bootloader", offset: 0x00000, size: 32K,  used: 24K,  access: "RX", note: "双槽校验与 CAN DFU 引导" }
  - { name: "App_A",      offset: 0x08000, size: 224K, used: 184K, access: "RX", note: "主固件槽" }
  - { name: "App_B",      offset: 0x40000, size: 224K, access: "RX", note: "备份/OTA 升级槽" }
  - { name: "Param_NV",   offset: 0x78000, size: 32K,  used: 4K,   access: "RW", note: "电机参数与校准表" }
```

---

## 2. 工程参数实时核算（`calc`）

拖动下方输入滑块可实时观察 PWM 频率与电流采样低通滤波截止频率的变化，满意后点击「写回源码」即可同步进文档并支持 `Ctrl+Z` 撤回。

```calc
# title: TIM1 中心对齐 PWM 与相电流采样 RC 滤波核算
f_clk = 168MHz
psc = 0         # @range(0, 15, 1) TIM1 预分频器
arr = 4199      # @range(1000, 8400, 1) 自动重装载值
f_pwm = f_clk / (2 * (psc + 1) * (arr + 1)) # @unit(Hz) 中心对齐载波频率
assert f_pwm == 20kHz +/- 0.5%

r_filt = 1kOhm  # 采样滤波电阻
c_filt = 10nF   # 采样滤波电容
fc = 1 / (2 * pi * r_filt * c_filt) # @unit(Hz) 电流环抗混叠截止频率
assert fc > 10kHz
```

---

## 3. Datasheet PDF 矩形切片引用

单击下方切片即可在右侧栏打开 `STM32F407_Excerpt.pdf` 完整原页并高亮对应区域，支持在侧栏重新框选切片写回文档：

![TIM1 互补输出与死区时序图](../datasheets/STM32F407_Excerpt.pdf#page=1&rect=60,140,940,510)

---

## 4. 嘉立创 EDA 原理图嵌入与软硬件引脚契约

点击顶部器件位号标签（`U1`、`U2`、`R1`）可直接在右侧打开网表引脚面板并联动代码引用；点击「交互原理图」可离线加载同源 `easyeda-viewer` 进行居中高亮定位并导出高清 PNG 静态降级图：

![FOC 驱动级原理图](../.emde/diagrams/foc_power.png#emde-eda=../hardware/foc_power.epro2&doc=SCH_Power&focus=U1,U2,R1)

### 引脚分配与软硬件契约表

切换至顶栏 **「校对」** 模式时，EMDE 会自动比对下表与已加载的 `.epro2`/`.enet` 网表及固件宏定义：

| 位号 | 引脚 | 网络 | 说明 |
| --- | --- | --- | --- |
| `U1` | `PA8` | `PWM_UH` | TIM1_CH1 U 相上桥 PWM 输出 |
| `U1` | `PB12` | `FOC_BKIN` | DRV8301 硬件过流刹停输入 |
| `U1` | `PA0` | `IA_SENSE` | U 相采样放大输出至 ADC1_IN0 |
| `U2` | `12` | `PWM_UH` | 驱动芯片 U 相上桥驱动输入 |
| `R1` | `1` | `PHASE_U_SHUNT` | 5 mΩ 2512 相电流采样电阻 |

> 提示：随时按 `Ctrl+K` 输入 `%TIM1 BDTR` 直达 SVD 寄存器，或输入 `$U1` / `$PWM_UH` 直达原理图器件与网络。
