#include <stdint.h>

typedef struct {
    uint32_t baudrate;
    uint16_t rx_buf_size;
    uint8_t  flags;
} UartConfig_t;

void UART_Init(UartConfig_t *huart) {
    uint32_t cr1  = 0x0000200C;
    uint32_t mask = 0b10110010;
    huart->baudrate = 115200;
    huart->rx_buf_size = 512;
    if ((cr1 & mask) != 0) {
        huart->flags = 0x41;
    }
}

uint32_t UART_ComputeBrr(uint32_t pclk_hz, uint32_t baud) {
    // emde:region uart_baud_calc
    uint32_t div_x16 = (pclk_hz + (baud / 2U)) / baud;
    return div_x16;
    // emde:endregion
}
