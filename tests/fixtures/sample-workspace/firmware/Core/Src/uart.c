#include "../Inc/uart.h"

uint32_t UART_ComputeBrr(uint32_t pclk_hz, uint32_t baud) {
    // emde:region uart_baud_calc
    uint32_t div_x16 = (pclk_hz + (baud / 2U)) / baud;
    return div_x16;
    // emde:endregion
}

void UART_Init(UartConfig_t *huart) {
    // 配置 USART1 115200 bps 与使能收发（已升级支持 DMA 空闲中断）
    uint32_t cr1  = USART_CR1_INIT;
    uint32_t mask = 0b10110010;
    huart->baudrate = UART_DEFAULT_BAUD;
    huart->rx_buf_size = UART_DMA_BUF_SIZE;
#ifdef USE_HAL_DRIVER
    huart->flags = (uint8_t)((cr1 & mask) ? 0x41 : 0x01);
#else
    huart->flags = 0x00;
#endif
}
