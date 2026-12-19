#include "motor_ctrl.h"

uint8_t CAN_CalcCrc8(const uint8_t *buf, uint8_t len) {
    // emde:region can_crc8_calc
    uint8_t crc = 0xFFU;
    for (uint8_t i = 0U; i < len; i++) {
        crc ^= buf[i];
        for (uint8_t b = 0U; b < 8U; b++) {
            if ((crc & 0x80U) != 0U) {
                crc = (uint8_t)((crc << 1U) ^ 0x31U); /* CRC-8/MAXIM-DOW 多项式 */
            } else {
                crc <<= 1U;
            }
        }
    }
    return crc;
    // emde:endregion
}

void CAN_PackTelemetry(const MotorState_t *motor, CanTelemetryFrame_t *out) {
    out->node_id        = (uint8_t)CAN_NODE_ID_DEFAULT;
    out->mode_and_flags = (uint8_t)((motor->mode & 0x0FU) | ((motor->fault_flags != 0U) ? 0x80U : 0x00U));
    out->iq_ma          = motor->iq_ma;
    out->elec_angle     = motor->elec_angle;
    out->vbus_dv        = (uint8_t)(motor->vbus_mv / 100U);
    out->crc8           = CAN_CalcCrc8((const uint8_t *)out, 7U);
}

int32_t CAN_ParseCommand(MotorState_t *motor, const uint8_t payload[8]) {
    uint8_t expected = CAN_CalcCrc8(payload, 7U);
    if (expected != payload[7]) {
        return -1;
    }
    uint8_t req_mode = payload[1] & 0x0FU;
    int16_t req_iq   = (int16_t)((uint16_t)payload[2] | ((uint16_t)payload[3] << 8U));
    motor->mode      = req_mode;
    motor->iq_ref_ma = req_iq;
    return 0;
}
