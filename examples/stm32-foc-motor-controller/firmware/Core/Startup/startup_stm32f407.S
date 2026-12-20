/* STM32F407VG Cortex-M4F Reset & HardFault startup assembly
 * Demonstrates GAS directives, C preprocessor, registers, labels & block folding
 */
#include "board_config.h"

    .syntax unified
    .cpu cortex-m4
    .fpu fpv4-sp-d16
    .thumb

    .equ  SCB_CPACR_ADDR, 0xE000ED88    /* Cortex-M4 FPU 协处理器访问控制寄存器 */
    .equ  FPU_CP10_CP11_FULL, 0x00F00000

    .section .isr_vector, "a", %progbits
    .global g_pfnVectors
g_pfnVectors:
    .word _estack
    .word Reset_Handler
    .word NMI_Handler
    .word HardFault_Handler
    .word TIM1_UP_TIM10_IRQHandler

    .section .text.Reset_Handler
    .global Reset_Handler
    .type Reset_Handler, %function
Reset_Handler:
    ldr   r0, =_estack          /* 初始化主栈指针 MSP */
    mov   sp, r0
    ldr   r1, =_sdata
    ldr   r2, =_edata
    ldr   r3, =_sidata

1:                              /* 复制 .data 初始化段到 SRAM */
    cmp   r1, r2
    bge   2f
    ldr   r0, [r3], #4
    str   r0, [r1], #4
    b     1b

2:                              /* 清零 .bss 段 */
    ldr   r1, =_sbss
    ldr   r2, =_ebss
    movs  r0, #0
.Lbss_loop:
    cmp   r1, r2
    bge   .Lenter_main
    str   r0, [r1], #4
    b     .Lbss_loop

.Lenter_main:
    bl    SystemInit
    bl    main
    b     .

    .size Reset_Handler, .-Reset_Handler

    .section .text.TIM1_UP_TIM10_IRQHandler
    .global TIM1_UP_TIM10_IRQHandler
    .type TIM1_UP_TIM10_IRQHandler, %function
TIM1_UP_TIM10_IRQHandler:       /* 20 kHz FOC 电流环汇编桩，跳转到 C 核心 */
    push  {r0-r3, lr}
    bl    FOC_StepCurrentLoop
    pop   {r0-r3, pc}
    .size TIM1_UP_TIM10_IRQHandler, .-TIM1_UP_TIM10_IRQHandler
