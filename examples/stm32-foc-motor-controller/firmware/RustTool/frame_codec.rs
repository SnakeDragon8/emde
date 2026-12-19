/// 上位机 Rust CAN 遥测帧解包器（与固件 `CanTelemetryFrame_t` 字节级对齐）
#[repr(C, packed)]
#[derive(Debug, Clone, Copy)]
pub struct CanTelemetryFrame {
    pub node_id: u8,
    pub mode_and_flags: u8,
    pub iq_ma: i16,
    pub elec_angle: u16,
    pub vbus_dv: u8,
    pub crc8: u8,
}

pub fn calc_crc8(bytes: &[u8]) -> u8 {
    let mut crc: u8 = 0xFF;
    for &b in bytes {
        crc ^= b;
        for _ in 0..8 {
            crc = if (crc & 0x80) != 0 {
                (crc << 1) ^ 0x31
            } else {
                crc << 1
            };
        }
    }
    crc
}

pub fn decode_telemetry(raw: &[u8; 8]) -> Option<CanTelemetryFrame> {
    if calc_crc8(&raw[..7]) != raw[7] {
        return None;
    }
    Some(CanTelemetryFrame {
        node_id: raw[0],
        mode_and_flags: raw[1],
        iq_ma: i16::from_le_bytes([raw[2], raw[3]]),
        elec_angle: u16::from_le_bytes([raw[4], raw[5]]),
        vbus_dv: raw[6],
        crc8: raw[7],
    })
}
