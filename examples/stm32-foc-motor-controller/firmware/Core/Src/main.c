#include "motor_ctrl.h"

static FocMotorConfig_t g_motor_cfg = {
    .pole_pairs = 7U,
    .phase_r_mohm = 120U,
    .phase_l_uh = 85U,
    .encoder_zero_offset = 1024U,
    .direction_inv = 0U,
    .max_iq_ma = 25000U,
    .hal_tim_handle = 0,
};

static MotorState_t g_motor_state;

/* 配置 STM32F407VG 168 MHz 主时钟与 FPU 协处理器使能 */
void SystemInit(void) {
    g_motor_state.mode = (uint8_t)FOC_MODE_IDLE;
    g_motor_state.vbus_mv = 24000U;
}

/* 不可屏蔽中断处理桩 */
void NMI_Handler(void) {
    FOC_ApplyFaultPolicy(&g_motor_state, FAULT_WATCHDOG_BARK);
}

/* 硬件异常故障停机：立即拉低 TIM1 主输出使能 (MOE) */
void HardFault_Handler(void) {
    FOC_ApplyFaultPolicy(&g_motor_state, FAULT_CRITICAL_MASK);
    for (;;) {
    }
}

/* 固件主入口：初始化 TIM1 PWM 硬件并进入主状态机循环 */
int main(void) {
    FOC_InitHardware(&g_motor_cfg);
    g_motor_state.mode = (uint8_t)FOC_MODE_TORQUE_IQ;

    for (;;) {
        FOC_StepCurrentLoop(&g_motor_state, &g_motor_cfg);
    }
}
