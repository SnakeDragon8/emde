#include "motor_ctrl.h"

uint16_t SPI_ReadEncoderAngle(uint16_t raw_word, uint8_t *parity_ok) {
    // emde:region spi_angle_decode
    uint16_t bits = raw_word;
    bits ^= bits >> 8U;
    bits ^= bits >> 4U;
    bits ^= bits >> 2U;
    bits ^= bits >> 1U;
    uint8_t even_ok = (uint8_t)((bits & 1U) == 0U);
    uint8_t ef_flag = (uint8_t)((raw_word & AS5048A_EF_BIT) != 0U);

    if (parity_ok != 0) {
        *parity_ok = (uint8_t)(even_ok && !ef_flag);
    }
    return (uint16_t)(raw_word & AS5048A_ANGLE_MASK);
    // emde:endregion
}
