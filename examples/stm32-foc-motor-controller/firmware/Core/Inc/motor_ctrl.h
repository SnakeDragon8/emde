#ifndef FOC_MOTOR_CTRL_H
#define FOC_MOTOR_CTRL_H

#include "board_config.h"
#include "foc_types.h"

void     FOC_InitHardware(const FocMotorConfig_t *cfg);
void     FOC_StepCurrentLoop(MotorState_t *motor, const FocMotorConfig_t *cfg);
uint8_t  FOC_ComputeSvpwmSector(int32_t v_alpha, int32_t v_beta, uint16_t *ccr_abc);
void     FOC_ApplyFaultPolicy(MotorState_t *motor, uint32_t fault_mask);

uint8_t  CAN_CalcCrc8(const uint8_t *buf, uint8_t len);
void     CAN_PackTelemetry(const MotorState_t *motor, CanTelemetryFrame_t *out);
int32_t  CAN_ParseCommand(MotorState_t *motor, const uint8_t payload[8]);

uint16_t SPI_ReadEncoderAngle(uint16_t raw_word, uint8_t *parity_ok);

#endif /* FOC_MOTOR_CTRL_H */
