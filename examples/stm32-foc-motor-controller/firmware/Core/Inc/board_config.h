#ifndef FOC_BOARD_CONFIG_H
#define FOC_BOARD_CONFIG_H

#include <stdint.h>

/* ==================== 时钟与 TIM1 三相互补 PWM ==================== */
#define SYSCLK_HZ             168000000U
#define APB2_TIM1_HZ          168000000U
#define PWM_FREQ_HZ           20000U
#define PWM_ARR_PERIOD        (APB2_TIM1_HZ / (2U * PWM_FREQ_HZ)) /* 4200 */
#define PWM_DEADTIME_TICKS    42U                                 /* 250 ns @ 168 MHz */

/* TIM1->CR1 控制寄存器位定义（中心对齐模式 1 + 自动重装载预装载 + 使能） */
#define TIM1_CR1_CEN          (1U << 0)
#define TIM1_CR1_CMS_CENTER1  (1U << 5)
#define TIM1_CR1_ARPE         (1U << 7)
#define TIM1_CR1_INIT         (TIM1_CR1_ARPE | TIM1_CR1_CMS_CENTER1 | TIM1_CR1_CEN)

/* TIM1->BDTR 刹车与死区寄存器 */
#define TIM1_BDTR_MOE         (1U << 15)
#define TIM1_BDTR_AOE         (1U << 14)
#define TIM1_BDTR_BKE         (1U << 12)
#define TIM1_BDTR_INIT        (TIM1_BDTR_MOE | TIM1_BDTR_BKE | PWM_DEADTIME_TICKS)

/* ==================== 故障掩码与保护阈值 ==================== */
#define FAULT_OVER_CURRENT    (1U << 0)
#define FAULT_OVER_VOLTAGE    (1U << 1)
#define FAULT_UNDER_VOLTAGE   (1U << 2)
#define FAULT_OVER_TEMP       (1U << 3)
#define FAULT_ENCODER_PARITY  (1U << 4)
#define FAULT_WATCHDOG_BARK   (1U << 7)
#define FAULT_CRITICAL_MASK   (FAULT_OVER_CURRENT | FAULT_OVER_VOLTAGE | FAULT_WATCHDOG_BARK)

/* ==================== 磁编码器与 CAN1 通信 ==================== */
#define AS5048A_ANGLE_MASK    0x3FFFU
#define AS5048A_EF_BIT        (1U << 14)
#define AS5048A_PARITY_BIT    (1U << 15)

#define CAN_NODE_ID_DEFAULT   0x12U
#define CAN_ID_CMD_TORQUE     0x201U
#define CAN_ID_TELEMETRY_FAST 0x281U
#define CAN_BAUD_BPS          1000000U

#define VBUS_LIMIT_MV         54000U
#define IPHASE_LIMIT_MA       35000U

#endif /* FOC_BOARD_CONFIG_H */
