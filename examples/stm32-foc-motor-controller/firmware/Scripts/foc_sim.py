"""STM32 FOC 电流环阶跃响应与 CAN CRC-8 离线验证脚本。"""

from dataclasses import dataclass


def can_crc8(payload: bytes) -> int:
    crc = 0xFF
    for byte in payload:
        crc ^= byte
        for _ in range(8):
            if crc & 0x80:
                crc = ((crc << 1) ^ 0x31) & 0xFF
            else:
                crc = (crc << 1) & 0xFF
    return crc


@dataclass
class FocPlant:
    phase_r_ohm: float = 0.18
    phase_l_h: float = 0.00024
    ts_sec: float = 1.0 / 20000.0

    def simulate_iq_step(self, iq_ref_a: float, kp: float, ki: float, steps: int = 80) -> list[float]:
        iq = 0.0
        integ = 0.0
        trace: list[float] = []
        for _ in range(steps):
            err = iq_ref_a - iq
            integ += err * ki * self.ts_sec
            vq = max(-24.0, min(24.0, kp * err + integ))
            diq = (vq - self.phase_r_ohm * iq) / self.phase_l_h
            iq += diq * self.ts_sec
            trace.append(round(iq, 4))
        return trace


if __name__ == "__main__":
    sample = bytes([0x12, 0x03, 0xE8, 0x03, 0xA0, 0x1F, 0xF0])
    print(f"CRC8 = 0x{can_crc8(sample):02X}")
    plant = FocPlant()
    print("Iq(5A step) tail:", plant.simulate_iq_step(5.0, kp=1.6, ki=640.0)[-5:])
