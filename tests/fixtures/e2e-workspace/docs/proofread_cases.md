---
title: 工程校对测试用例
---

# 工程校对测试用例

本文件刻意包含三类待校对项（切至顶部“校对”视图可逐条点击跳转定位）：

## 1. 失效的本地图片引用（Error）

![示波器抓包缺失](./assets/missing_waveform.png)

## 2. 缺失的本地源码锚点（Warning）

<!-- emde:src="firmware/Core/Src/spi_missing.c" symbol="SPI1_Init" hash="1a2b3c4d" -->
```c
void SPI1_Init(void) {
    uint32_t cr1 = 0x0344;
    (void)cr1;
}
```

## 3. 超过 80 行的内联 HTML（Info，可点“抽离”再点“还原内联”）

```html live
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
    <div class="cell">REG_00 · 0x00</div>
    <div class="cell">REG_01 · 0x04</div>
    <div class="cell">REG_02 · 0x08</div>
    <div class="cell">REG_03 · 0x0C</div>
    <div class="cell">REG_04 · 0x10</div>
    <div class="cell">REG_05 · 0x14</div>
    <div class="cell">REG_06 · 0x18</div>
    <div class="cell">REG_07 · 0x1C</div>
    <div class="cell">REG_08 · 0x20</div>
    <div class="cell">REG_09 · 0x24</div>
    <div class="cell">REG_10 · 0x28</div>
    <div class="cell">REG_11 · 0x2C</div>
    <div class="cell">REG_12 · 0x30</div>
    <div class="cell">REG_13 · 0x34</div>
    <div class="cell">REG_14 · 0x38</div>
    <div class="cell">REG_15 · 0x3C</div>
    <div class="cell">REG_16 · 0x40</div>
    <div class="cell">REG_17 · 0x44</div>
    <div class="cell">REG_18 · 0x48</div>
    <div class="cell">REG_19 · 0x4C</div>
    <div class="cell">REG_20 · 0x50</div>
    <div class="cell">REG_21 · 0x54</div>
    <div class="cell">REG_22 · 0x58</div>
    <div class="cell">REG_23 · 0x5C</div>
    <div class="cell">REG_24 · 0x60</div>
    <div class="cell">REG_25 · 0x64</div>
    <div class="cell">REG_26 · 0x68</div>
    <div class="cell">REG_27 · 0x6C</div>
    <div class="cell">REG_28 · 0x70</div>
    <div class="cell">REG_29 · 0x74</div>
    <div class="cell">REG_30 · 0x78</div>
    <div class="cell">REG_31 · 0x7C</div>
    <div class="cell">REG_32 · 0x80</div>
    <div class="cell">REG_33 · 0x84</div>
    <div class="cell">REG_34 · 0x88</div>
    <div class="cell">REG_35 · 0x8C</div>
    <div class="cell">REG_36 · 0x90</div>
    <div class="cell">REG_37 · 0x94</div>
    <div class="cell">REG_38 · 0x98</div>
    <div class="cell">REG_39 · 0x9C</div>
    <div class="cell">REG_40 · 0xA0</div>
    <div class="cell">REG_41 · 0xA4</div>
    <div class="cell">REG_42 · 0xA8</div>
    <div class="cell">REG_43 · 0xAC</div>
    <div class="cell">REG_44 · 0xB0</div>
    <div class="cell">REG_45 · 0xB4</div>
    <div class="cell">REG_46 · 0xB8</div>
    <div class="cell">REG_47 · 0xBC</div>
    <div class="cell">REG_48 · 0xC0</div>
    <div class="cell">REG_49 · 0xC4</div>
    <div class="cell">REG_50 · 0xC8</div>
    <div class="cell">REG_51 · 0xCC</div>
    <div class="cell">REG_52 · 0xD0</div>
    <div class="cell">REG_53 · 0xD4</div>
    <div class="cell">REG_54 · 0xD8</div>
    <div class="cell">REG_55 · 0xDC</div>
    <div class="cell">REG_56 · 0xE0</div>
    <div class="cell">REG_57 · 0xE4</div>
    <div class="cell">REG_58 · 0xE8</div>
    <div class="cell">REG_59 · 0xEC</div>
    <div class="cell">REG_60 · 0xF0</div>
    <div class="cell">REG_61 · 0xF4</div>
    <div class="cell">REG_62 · 0xF8</div>
    <div class="cell">REG_63 · 0xFC</div>
    <div class="cell">REG_64 · 0x100</div>
    <div class="cell">REG_65 · 0x104</div>
    <div class="cell">REG_66 · 0x108</div>
    <div class="cell">REG_67 · 0x10C</div>
    <div class="cell">REG_68 · 0x110</div>
    <div class="cell">REG_69 · 0x114</div>
    <div class="cell">REG_70 · 0x118</div>
    <div class="cell">REG_71 · 0x11C</div>
    <div class="cell">REG_72 · 0x120</div>
    <div class="cell">REG_73 · 0x124</div>
    <div class="cell">REG_74 · 0x128</div>
    <div class="cell">REG_75 · 0x12C</div>
  </div>
</body>
</html>
```
