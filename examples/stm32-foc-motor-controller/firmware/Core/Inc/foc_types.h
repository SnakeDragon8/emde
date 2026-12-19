#ifndef FOC_TYPES_H
#define FOC_TYPES_H

#include <stdint.h>

typedef enum {
    FOC_MODE_IDLE = 0,
    FOC_MODE_CALIB_OFFSET = 1,
    FOC_MODE_OPEN_LOOP = 2,
    FOC_MODE_TORQUE_IQ = 3,
    FOC_MODE_VELOCITY = 4,
    FOC_MODE_FAULT_SAFE = 5,
} FocMode_t;

typedef struct {
    int32_t out_min_mv;
    int32_t out_max_mv;
} FocLimits_t;

/* 嵌入式 PID 控制器：演示嵌套结构体与指针在不同 ABI 下的字节对齐 */
typedef struct {
    int32_t     kp_q12;
    int32_t     ki_q12;
    int32_t     integrator;
    FocLimits_t limits;
    uint16_t    sample_us;
    uint8_t     anti_windup;
} PidController_t;

/* 电机静态标定参数：在 32b / 64b / Pack(1) 下呈现不同填充字节 */
typedef struct {
    uint8_t   pole_pairs;
    uint16_t  phase_r_mohm;
    uint32_t  phase_l_uh;
    uint16_t  encoder_zero_offset;
    uint8_t   direction_inv;
    uint32_t  max_iq_ma;
    void     *hal_tim_handle;
} FocMotorConfig_t;

/* 运行期控制块：供 FOC_StepCurrentLoop 与 CAN_PackTelemetry 共享 */
typedef struct {
    uint8_t          mode;
    uint16_t         raw_angle;
    uint16_t         elec_angle;
    int16_t          ia_ma;
    int16_t          ib_ma;
    int16_t          id_ma;
    int16_t          iq_ma;
    int16_t          iq_ref_ma;
    uint16_t         vbus_mv;
    uint32_t         fault_flags;
    PidController_t *id_pid;
    PidController_t *iq_pid;
} MotorState_t;

/* CAN 2.0B 8 字节紧凑遥测帧：__attribute__((packed)) 零填充按字节贴紧 */
typedef struct __attribute__((packed)) {
    uint8_t  node_id;
    uint8_t  mode_and_flags;
    int16_t  iq_ma;
    uint16_t elec_angle;
    uint8_t  vbus_dv;
    uint8_t  crc8;
} CanTelemetryFrame_t;

#endif /* FOC_TYPES_H */
