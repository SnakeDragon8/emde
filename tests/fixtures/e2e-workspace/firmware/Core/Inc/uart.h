#ifndef EMDE_SAMPLE_UART_H
#define EMDE_SAMPLE_UART_H

#include <stdint.h>

#define APB2_CLK_HZ        84000000U
#define UART_DEFAULT_BAUD  115200U
#define USART_CR1_UE       (1U << 13)
#define USART_CR1_TE       (1U << 3)
#define USART_CR1_RE       (1U << 2)
#define USART_CR1_INIT     (USART_CR1_UE | USART_CR1_TE | USART_CR1_RE)
#define UART_DMA_BUF_SIZE  512U

typedef struct {
    uint32_t baudrate;
    uint16_t rx_buf_size;
    uint8_t  flags;
} UartConfig_t;

typedef struct {
    uint16_t sync_word;
    uint8_t  cmd_id;
    uint8_t  payload_len;
    uint32_t timestamp_us;
    uint16_t crc16;
} UartFrameHeader_t;

uint32_t UART_ComputeBrr(uint32_t pclk_hz, uint32_t baud);

typedef enum {
    UART_MODE_POLL = 0,
    UART_MODE_IT = 1,
    UART_MODE_DMA = 2,
} UartMode_t;

#endif /* EMDE_SAMPLE_UART_H */
