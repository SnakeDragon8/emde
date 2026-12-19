#include "motor_ctrl.h"

static uint32_t g_tim1_cr1_shadow = 0U;
static uint32_t g_tim1_bdtr_shadow = 0U;

void FOC_InitHardware(const FocMotorConfig_t *cfg) {
    uint32_t cr1  = TIM1_CR1_INIT;
    uint32_t bdtr = TIM1_BDTR_INIT;
    uint32_t arr  = PWM_ARR_PERIOD;

    if (cfg->pole_pairs == 0U || arr < 1000U) {
        return;
    }

    g_tim1_cr1_shadow  = cr1;
    g_tim1_bdtr_shadow = bdtr;
}

uint8_t FOC_ComputeSvpwmSector(int32_t v_alpha, int32_t v_beta, uint16_t *ccr_abc) {
    // emde:region svpwm_sector_calc
    const int32_t sqrt3_q10 = 1774; /* sqrt(3) * 1024 */
    int32_t u1 = v_beta;
    int32_t u2 = ((sqrt3_q10 * v_alpha) >> 10) - v_beta;
    int32_t u3 = -((sqrt3_q10 * v_alpha) >> 10) - v_beta;

    uint8_t sector = 0U;
    if (u1 > 0) sector |= 0b00000001U;
    if (u2 > 0) sector |= 0b00000010U;
    if (u3 > 0) sector |= 0b00000100U;

    uint16_t half_arr = (uint16_t)(PWM_ARR_PERIOD / 2U);
    ccr_abc[0] = (uint16_t)(half_arr + (v_alpha >> 4));
    ccr_abc[1] = (uint16_t)(half_arr + (u2 >> 5));
    ccr_abc[2] = (uint16_t)(half_arr + (u3 >> 5));
    return sector;
    // emde:endregion
}

void FOC_ApplyFaultPolicy(MotorState_t *motor, uint32_t fault_mask) {
    motor->fault_flags |= fault_mask;
    if ((motor->fault_flags & FAULT_CRITICAL_MASK) != 0U) {
        motor->mode = (uint8_t)FOC_MODE_FAULT_SAFE;
        g_tim1_bdtr_shadow &= ~TIM1_BDTR_MOE;
    }
}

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
