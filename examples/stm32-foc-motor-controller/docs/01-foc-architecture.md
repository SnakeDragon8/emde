---
title: STM32F407 无刷电机 FOC 伺服驱动架构与核心控制环
mcu: STM32F407VG
pwm: 20 kHz Center-Aligned SVPWM
firmware: v2.4.0
---

# STM32F407 无刷电机 FOC 伺服驱动架构

> 本工程是 **EMDE** 的全功能综合示例：在同一份技术文档中融合 **LaTeX 矢量公式**、**实时源码锚点与漂移 Diff**、**宏展开与交互式位视窗**、**条件编译灰化**、**Mermaid 状态机** 以及 **离线交互式 HTML/SVG 波形沙盒**。

## 1. 矢量控制数学模型（Clarke / Park 与离散 PI）

在 $f_{\text{PWM}} = 20\,\text{kHz}$（控制周期 $T_s = 50\,\mu\text{s}$）下，TIM1 中心对齐模式在计数器波谷触发 ADC1/2 注入采样，同步读取两相下桥电阻电流 $i_a, i_b$ 并重构 $i_c = -(i_a + i_b)$。经 Clarke 与 Park 变换转入同步旋转坐标系后，闭环目标为 $i_d^* = 0$、$i_q^*$ 跟踪力矩指令：

$$
\begin{bmatrix} i_d \\ i_q \end{bmatrix} = \begin{bmatrix} \cos\theta_e & \sin\theta_e \\ -\sin\theta_e & \cos\theta_e \end{bmatrix} \begin{bmatrix} i_\alpha \\ i_\beta \end{bmatrix}, \qquad G_{\text{PI}}(z) = K_p + K_i \frac{T_s}{1 - z^{-1}}
$$

对应硬件定时周期由宏 `PWM_ARR_PERIOD` 与寄存器初始化字 `TIM1_CR1_INIT` 决定；按住 `Ctrl` 点击文中的 `FOC_StepCurrentLoop`、`TIM1_CR1_INIT` 或 `MotorState_t` 可直接在右侧源码上下文窗追踪定义。

## 2. 20 kHz 电流环核心实现（实时源码锚点 + 宏展开 + 条件编译）

下方代码块已通过 `symbol="FOC_StepCurrentLoop"` 与固件源码实时绑定。你可以：

- 双击 `0x000000A1U`、`2100U` 或 `22000U` 唤出 **HEX / DEC / BIN + 可点击翻位 Bit Inspector**，点击图钉固定或拖到一旁；
- 双击 `VBUS_LIMIT_MV`、`AS5048A_ANGLE_MASK`、`FAULT_OVER_VOLTAGE` 查看递归宏展开与计算值；
- 光标停留在 `motor` 上按 `F8` 体验多色跨段变量追踪（右键高亮按钮可取消）；
- 按住 `Ctrl` 单击 `motor->raw_angle`、`cfg->pole_pairs` 或 `CAN_PackTelemetry` 体验跨文件嵌套追踪与结构体视图联动。

<!-- emde:src="firmware/Core/Src/foc_core.c" symbol="FOC_StepCurrentLoop" -->
```c
void FOC_StepCurrentLoop(MotorState_t *motor, const FocMotorConfig_t *cfg) {
    uint16_t ccr_abc[3] = { 2100U, 2100U, 2100U };
    uint32_t reg_snapshot = 0x000000A1U;

    if (motor->vbus_mv > VBUS_LIMIT_MV) {
        FOC_ApplyFaultPolicy(motor, FAULT_OVER_VOLTAGE);
        return;
    }

    uint16_t mech_angle = (uint16_t)((motor->raw_angle - cfg->encoder_zero_offset) & AS5048A_ANGLE_MASK);
    motor->elec_angle = (uint16_t)((mech_angle * cfg->pole_pairs) & AS5048A_ANGLE_MASK);

    int32_t iq_err = (int32_t)motor->iq_ref_ma - (int32_t)motor->iq_ma;
    int32_t vd_cmd = 0;
#ifdef FOC_ENABLE_FIELD_WEAKENING
    if (motor->vbus_mv < 22000U && motor->iq_ref_ma > 12000) {
        vd_cmd = -((iq_err * 3) >> 4);
    }
#else
    vd_cmd = 0; /* 传统 Id = 0 控制（未启用弱磁分支） */
#endif

#if 0
    /* 早期开环强拖调试代码：量产固件中已禁用 */
    motor->mode = (uint8_t)FOC_MODE_OPEN_LOOP;
#endif

    int32_t vq_cmd = (iq_err * motor->iq_pid->kp_q12) >> 12;
    (void)FOC_ComputeSvpwmSector(vd_cmd, vq_cmd, ccr_abc);
    (void)reg_snapshot;

#ifdef CAN_TELEMETRY_ENABLE
    CanTelemetryFrame_t tx_frame;
    CAN_PackTelemetry(motor, &tx_frame);
#endif
}
```

## 3. SVPWM 扇区计算（刻意保留的源码漂移演示）

下方锚点绑定 `region="svpwm_sector_calc"`，文档中仍是旧版定点近似系数 `1773` 且尚未接入 `PWM_ARR_PERIOD / 2U`。EMDE 会自动在代码块上方与右下角状态栏标出 **「漂移」**——点击即可展开带语法高亮的行内 Diff 抽屉，一键「同步源码」后仍可用 `Ctrl+Z` 完整撤销。

<!-- emde:src="firmware/Core/Src/foc_core.c" region="svpwm_sector_calc" -->
```c
    const int32_t sqrt3_q10 = 1773; /* 旧版近似值 */
    int32_t u1 = v_beta;
    int32_t u2 = ((sqrt3_q10 * v_alpha) >> 10) - v_beta;
    int32_t u3 = -((sqrt3_q10 * v_alpha) >> 10) - v_beta;

    uint8_t sector = 0U;
    if (u1 > 0) sector |= 0b00000001U;
    if (u2 > 0) sector |= 0b00000010U;
    if (u3 > 0) sector |= 0b00000100U;

    ccr_abc[0] = (uint16_t)(2100U + (v_alpha >> 4));
    ccr_abc[1] = (uint16_t)(2100U + (u2 >> 5));
    ccr_abc[2] = (uint16_t)(2100U + (u3 >> 5));
    return sector;
```

## 4. 驱动器状态机流转（Mermaid 实时渲染）

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> CALIB_OFFSET : 上电自检通过
    CALIB_OFFSET --> TORQUE_IQ : 零偏标定完成
    TORQUE_IQ --> VELOCITY : CAN 切速度环
    VELOCITY --> TORQUE_IQ : CAN 切力矩环
    TORQUE_IQ --> FAULT_SAFE : 过流 / 过压 / BKIN
    VELOCITY --> FAULT_SAFE : 编码器校验失败
    FAULT_SAFE --> IDLE : 故障复位指令
```

## 5. TIM1 三相互补 PWM 与死区实时波形沙盒（HTML Live + 一键抽离）

点击下方交互器中的 **SVPWM 扇区** 或 **死区时间** 按钮，观察 `CH1 / CH1N` 互补波形与死区间隙实时变化；点击顶栏 **「抽离」** 可将其分离为标准 Markdown 侧车文件 `.emde/diagrams/*.emde.html`（`Ctrl+Z` 可撤回）。

```html live
<div style="font-family: var(--emde-font-sans, 'HarmonyOS Sans SC', 'Noto Sans SC', 'Microsoft YaHei UI', sans-serif); padding: 14px 16px; color: var(--emde-fg, #1e293b);">
  <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
    <strong style="font-size:13px;">TIM1 三相互补 PWM + 死区交互演示（20 kHz · ARR = 4200）</strong>
    <div style="display:flex; gap:5px; flex-wrap:wrap;" id="controls">
      <button data-sec="1" style="padding:3px 9px; border-radius:6px; border:1px solid #2563eb; background:#2563eb; color:#fff; font-size:11.5px; cursor:pointer;">扇区 I</button>
      <button data-sec="3" style="padding:3px 9px; border-radius:6px; border:1px solid #cbd5e1; background:transparent; color:inherit; font-size:11.5px; cursor:pointer;">扇区 III</button>
      <button data-sec="5" style="padding:3px 9px; border-radius:6px; border:1px solid #cbd5e1; background:transparent; color:inherit; font-size:11.5px; cursor:pointer;">扇区 V</button>
      <button id="dtBtn" style="padding:3px 9px; border-radius:6px; border:1px solid #f59e0b; background:rgba(245,158,11,0.12); color:#b45309; font-size:11.5px; cursor:pointer;">死区: 250 ns</button>
    </div>
  </div>
  <svg id="waveSvg" viewBox="0 0 680 156" style="width:100%; height:auto; display:block; border-radius:8px; background:rgba(148,163,184,0.08); border:1px solid rgba(148,163,184,0.2);"></svg>
  <div id="readout" style="margin-top:8px; font-family: var(--emde-font-mono, 'JetBrains Mono', Consolas, 'HarmonyOS Sans SC', 'Noto Sans SC', 'Microsoft YaHei UI', monospace); font-size:12px; opacity:0.82;"></div>
</div>
<script>
  const SECTORS = {
    1: { name: "扇区 I (0°~60°)",   ccr: [3360, 2100, 840] },
    3: { name: "扇区 III (120°~180°)", ccr: [960, 3420, 2180] },
    5: { name: "扇区 V (240°~300°)",   ccr: [2260, 920, 3480] }
  };
  const DEADTIMES = [0, 250, 500];
  let curSec = 1;
  let dtIdx = 1;

  function makePulsePath(yHi, yLo, duty, dtPx, complement) {
    const start = 80;
    const span = 570;
    const half = (span * duty) / 2;
    const mid = start + span / 2;
    const x1 = Math.max(start + 14, mid - half + (complement ? -dtPx : dtPx));
    const x2 = Math.min(start + span - 14, mid + half + (complement ? dtPx : -dtPx));
    if (!complement) {
      return `M ${start} ${yLo} L ${x1} ${yLo} L ${x1} ${yHi} L ${x2} ${yHi} L ${x2} ${yLo} L ${start + span} ${yLo}`;
    }
    return `M ${start} ${yHi} L ${x1} ${yHi} L ${x1} ${yLo} L ${x2} ${yLo} L ${x2} ${yHi} L ${start + span} ${yHi}`;
  }

  function render() {
    const s = SECTORS[curSec];
    const dtNs = DEADTIMES[dtIdx];
    const dtPx = dtNs / 28;
    const svg = document.getElementById("waveSvg");
    const duties = s.ccr.map((v) => v / 4200);
    const ch1  = makePulsePath(20, 44, duties[0], dtPx, false);
    const ch1n = makePulsePath(56, 80, duties[0], dtPx, true);
    const ch2  = makePulsePath(96, 118, duties[1], dtPx, false);
    const ch3  = makePulsePath(128, 148, duties[2], dtPx, false);
    svg.innerHTML = `
      <text x="14" y="37" font-size="11.5" font-family="JetBrains Mono, monospace" fill="#2563eb">CH1 (U+)</text>
      <path d="${ch1}" fill="none" stroke="#2563eb" stroke-width="2.2"/>
      <text x="14" y="73" font-size="11.5" font-family="JetBrains Mono, monospace" fill="#0ea5e9">CH1N (U-)</text>
      <path d="${ch1n}" fill="none" stroke="#0ea5e9" stroke-width="2" stroke-dasharray="${dtNs === 0 ? '4 2' : 'none'}"/>
      <text x="14" y="112" font-size="11.5" font-family="JetBrains Mono, monospace" fill="#059669">CH2 (V+)</text>
      <path d="${ch2}" fill="none" stroke="#059669" stroke-width="2"/>
      <text x="14" y="143" font-size="11.5" font-family="JetBrains Mono, monospace" fill="#7c3aed">CH3 (W+)</text>
      <path d="${ch3}" fill="none" stroke="#7c3aed" stroke-width="2"/>
    `;
    document.getElementById("readout").textContent =
      `${s.name} · CCR1=${s.ccr[0]} (${Math.round(duties[0]*100)}%) · CCR2=${s.ccr[1]} (${Math.round(duties[1]*100)}%) · CCR3=${s.ccr[2]} (${Math.round(duties[2]*100)}%) · DeadTime=${dtNs} ns`;
  }

  document.querySelectorAll("#controls button[data-sec]").forEach((btn) => {
    btn.addEventListener("click", () => {
      curSec = Number(btn.dataset.sec);
      document.querySelectorAll("#controls button[data-sec]").forEach((b) => {
        const on = Number(b.dataset.sec) === curSec;
        b.style.background = on ? "#2563eb" : "transparent";
        b.style.color = on ? "#fff" : "inherit";
        b.style.borderColor = on ? "#2563eb" : "#cbd5e1";
      });
      render();
    });
  });

  document.getElementById("dtBtn").addEventListener("click", (e) => {
    dtIdx = (dtIdx + 1) % DEADTIMES.length;
    e.target.textContent = `死区: ${DEADTIMES[dtIdx]} ns`;
    render();
  });

  render();
</script>
```

---

继续阅读下一篇：[CAN 通信协议、结构体内存对齐与多语言源码](./02-can-protocol-and-memory.md) 或 [上板调试日志与校对体检样本](./03-bringup-and-proofread.md)。
