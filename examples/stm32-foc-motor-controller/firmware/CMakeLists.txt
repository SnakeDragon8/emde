# STM32F407 FOC Servo Drive CMake Configuration
cmake_minimum_required(VERSION 3.22)
project(stm32_foc_drive LANGUAGES C ASM)

set(MCU_ARCH_FLAGS -mcpu=cortex-m4 -mthumb -mfpu=fpv4-sp-d16 -mfloat-abi=hard)
set(LINKER_SCRIPT "${CMAKE_CURRENT_SOURCE_DIR}/STM32F407VG_FLASH.ld")

add_executable(foc_drive.elf
    Core/Startup/startup_stm32f407.S
    Core/Src/foc_core.c
    Core/Src/can_proto.c
    Core/Src/encoder_spi.c
)

target_include_directories(foc_drive.elf PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/Core/Inc"
)

target_compile_definitions(foc_drive.elf PRIVATE
    STM32F407xx
    FOC_PWM_FREQ_HZ=20000
    "$<$<CONFIG:Debug>:FOC_ENABLE_TRACE=1>"
)

if(CMAKE_BUILD_TYPE STREQUAL "Release")
    target_compile_options(foc_drive.elf PRIVATE ${MCU_ARCH_FLAGS} -O2 -ffunction-sections)
else()
    target_compile_options(foc_drive.elf PRIVATE ${MCU_ARCH_FLAGS} -Og -g3)
endif()

target_link_options(foc_drive.elf PRIVATE
    ${MCU_ARCH_FLAGS}
    "-T${LINKER_SCRIPT}"
    -Wl,--gc-sections
)
