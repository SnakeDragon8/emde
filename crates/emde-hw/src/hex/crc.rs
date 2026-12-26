//! CRC8 / CRC16 / CRC32 & Checksum verification engine supporting standard presets and custom polynomials.

use crate::hex::input::VerifyDirective;
use crate::Endianness;
use crc::{Algorithm, Crc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum VerifyStatus {
    Pass,
    Fail,
    ComputedOnly,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifyResult {
    pub algorithm: String,
    pub status: VerifyStatus,
    pub width_bits: u8,
    pub range_start: usize,
    pub range_end: usize,
    pub target_start: Option<usize>,
    pub target_end: Option<usize>,
    pub computed: u32,
    pub computed_hex: String,
    pub expected: Option<u32>,
    pub expected_hex: Option<String>,
    pub message: Option<String>,
}

const ALG_CRC8_SMBUS: Algorithm<u8> = Algorithm {
    width: 8,
    poly: 0x07,
    init: 0x00,
    refin: false,
    refout: false,
    xorout: 0x00,
    check: 0xF4,
    residue: 0x00,
};

const ALG_CRC8_MAXIM: Algorithm<u8> = Algorithm {
    width: 8,
    poly: 0x31,
    init: 0x00,
    refin: true,
    refout: true,
    xorout: 0x00,
    check: 0xA1,
    residue: 0x00,
};

/// Poly 0x31, Init 0xFF, no reflect, xorout 0x00 (Sensirion / STM32 FOC CAN CRC-8)
const ALG_CRC8_SENSIRION: Algorithm<u8> = Algorithm {
    width: 8,
    poly: 0x31,
    init: 0xFF,
    refin: false,
    refout: false,
    xorout: 0x00,
    check: 0x00,
    residue: 0x00,
};

const ALG_CRC16_MODBUS: Algorithm<u16> = Algorithm {
    width: 16,
    poly: 0x8005,
    init: 0xFFFF,
    refin: true,
    refout: true,
    xorout: 0x0000,
    check: 0x4B37,
    residue: 0x0000,
};

const ALG_CRC16_CCITT_FALSE: Algorithm<u16> = Algorithm {
    width: 16,
    poly: 0x1021,
    init: 0xFFFF,
    refin: false,
    refout: false,
    xorout: 0x0000,
    check: 0x29B1,
    residue: 0x0000,
};

const ALG_CRC16_XMODEM: Algorithm<u16> = Algorithm {
    width: 16,
    poly: 0x1021,
    init: 0x0000,
    refin: false,
    refout: false,
    xorout: 0x0000,
    check: 0x31C3,
    residue: 0x0000,
};

const ALG_CRC32_IEEE: Algorithm<u32> = Algorithm {
    width: 32,
    poly: 0x04C11DB7,
    init: 0xFFFFFFFF,
    refin: true,
    refout: true,
    xorout: 0xFFFFFFFF,
    check: 0xCBF43926,
    residue: 0xDEBB20E3,
};

const ALG_CRC32_MPEG2: Algorithm<u32> = Algorithm {
    width: 32,
    poly: 0x04C11DB7,
    init: 0xFFFFFFFF,
    refin: false,
    refout: false,
    xorout: 0x00000000,
    check: 0x0376E6E7,
    residue: 0x00000000,
};

/// Resolve a slice expression like `0..-2`, `-2..`, `2..10`, `..` against `total_len`.
pub fn resolve_slice_range(expr: &str, total_len: usize) -> Result<(usize, usize), String> {
    let trimmed = expr.trim();
    let Some((lhs, rhs)) = trimmed.split_once("..") else {
        let single = parse_signed_index(trimmed, total_len)?;
        return if single < total_len {
            Ok((single, single + 1))
        } else {
            Err(format!("索引越界：{trimmed} (总长 {total_len})"))
        };
    };
    let start = if lhs.trim().is_empty() {
        0
    } else {
        parse_signed_index(lhs.trim(), total_len)?
    };
    let end = if rhs.trim().is_empty() {
        total_len
    } else {
        parse_signed_index(rhs.trim(), total_len)?
    };
    if start > end || end > total_len {
        return Err(format!("无效切片范围 {trimmed}（总长度 {total_len} B）"));
    }
    Ok((start, end))
}

fn parse_signed_index(raw: &str, total_len: usize) -> Result<usize, String> {
    let n = if let Some(neg) = raw.strip_prefix('-') {
        let abs = parse_unsigned(neg)?;
        let total_i = total_len as i64;
        let idx = total_i - abs as i64;
        if idx < 0 {
            return Err(format!("负索引越界：{raw} (总长 {total_len})"));
        }
        idx as usize
    } else {
        parse_unsigned(raw)?
    };
    Ok(n)
}

fn parse_unsigned(raw: &str) -> Result<usize, String> {
    let s = raw.trim();
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        usize::from_str_radix(hex, 16).map_err(|_| format!("无效十六进制索引：{raw}"))
    } else {
        s.parse::<usize>().map_err(|_| format!("无效整数索引：{raw}"))
    }
}

fn compute_custom_crc(
    data: &[u8],
    width: u8,
    poly: u32,
    init: u32,
    refin: bool,
    refout: bool,
    xorout: u32,
) -> Result<(u32, u8), String> {
    match width {
        8 => {
            let mut crc = (init & 0xFF) as u8;
            let p = (poly & 0xFF) as u8;
            for &byte in data {
                let b = if refin { byte.reverse_bits() } else { byte };
                crc ^= b;
                for _ in 0..8 {
                    if (crc & 0x80) != 0 {
                        crc = (crc << 1) ^ p;
                    } else {
                        crc <<= 1;
                    }
                }
            }
            if refout {
                crc = crc.reverse_bits();
            }
            crc ^= (xorout & 0xFF) as u8;
            Ok((u32::from(crc), 8))
        }
        16 => {
            let mut crc = (init & 0xFFFF) as u16;
            let p = (poly & 0xFFFF) as u16;
            for &byte in data {
                let b = if refin { byte.reverse_bits() } else { byte };
                crc ^= u16::from(b) << 8;
                for _ in 0..8 {
                    if (crc & 0x8000) != 0 {
                        crc = (crc << 1) ^ p;
                    } else {
                        crc <<= 1;
                    }
                }
            }
            if refout {
                crc = crc.reverse_bits();
            }
            crc ^= (xorout & 0xFFFF) as u16;
            Ok((u32::from(crc), 16))
        }
        32 => {
            let mut crc = init;
            for &byte in data {
                let b = if refin { byte.reverse_bits() } else { byte };
                crc ^= u32::from(b) << 24;
                for _ in 0..8 {
                    if (crc & 0x8000_0000) != 0 {
                        crc = (crc << 1) ^ poly;
                    } else {
                        crc <<= 1;
                    }
                }
            }
            if refout {
                crc = crc.reverse_bits();
            }
            crc ^= xorout;
            Ok((crc, 32))
        }
        other => Err(format!("不支持的自定义 CRC 位宽：{other}（仅支持 8 / 16 / 32）")),
    }
}

pub fn compute_checksum(dir: &VerifyDirective, data: &[u8]) -> Result<(u32, u8), String> {
    match dir.algorithm.as_str() {
        "crc8" | "crc8-smbus" => Ok((u32::from(Crc::<u8>::new(&ALG_CRC8_SMBUS).checksum(data)), 8)),
        "crc8-maxim" | "crc8-dallas" => {
            Ok((u32::from(Crc::<u8>::new(&ALG_CRC8_MAXIM).checksum(data)), 8))
        }
        "crc8-sensirion" | "crc8-can" | "crc8-0x31" => {
            Ok((u32::from(Crc::<u8>::new(&ALG_CRC8_SENSIRION).checksum(data)), 8))
        }
        "crc16" | "crc16-modbus" | "modbus" => Ok((
            u32::from(Crc::<u16>::new(&ALG_CRC16_MODBUS).checksum(data)),
            16,
        )),
        "crc16-ccitt" | "crc16-ccitt-false" | "ccitt" => Ok((
            u32::from(Crc::<u16>::new(&ALG_CRC16_CCITT_FALSE).checksum(data)),
            16,
        )),
        "crc16-xmodem" | "xmodem" => Ok((
            u32::from(Crc::<u16>::new(&ALG_CRC16_XMODEM).checksum(data)),
            16,
        )),
        "crc32" | "crc32-ieee" | "crc32-iso" => {
            Ok((Crc::<u32>::new(&ALG_CRC32_IEEE).checksum(data), 32))
        }
        "crc32-mpeg2" | "crc32-stm32" => Ok((Crc::<u32>::new(&ALG_CRC32_MPEG2).checksum(data), 32)),
        "sum8" => {
            let sum = data.iter().fold(0u8, |acc, &b| acc.wrapping_add(b));
            Ok((u32::from(sum), 8))
        }
        "sum16" | "sum16-le" | "sum16-be" => {
            let sum = data
                .iter()
                .fold(0u16, |acc, &b| acc.wrapping_add(u16::from(b)));
            Ok((u32::from(sum), 16))
        }
        "xor8" | "bcc" => {
            let x = data.iter().fold(0u8, |acc, &b| acc ^ b);
            Ok((u32::from(x), 8))
        }
        "custom" => compute_custom_crc(
            data,
            dir.custom_width.unwrap_or(16),
            dir.custom_poly.unwrap_or(0x1021),
            dir.custom_init.unwrap_or(0xFFFF),
            dir.custom_refin.unwrap_or(false),
            dir.custom_refout.unwrap_or(false),
            dir.custom_xorout.unwrap_or(0x0000),
        ),
        other => Err(format!("未知校验算法：{other}")),
    }
}

fn format_hex_width(value: u32, width_bits: u8) -> String {
    match width_bits {
        8 => format!("0x{:02X}", value & 0xFF),
        16 => format!("0x{:04X}", value & 0xFFFF),
        _ => format!("0x{value:08X}"),
    }
}

fn read_u32_with_endian(slice: &[u8], endian: Endianness) -> Result<u32, String> {
    match slice.len() {
        1 => Ok(u32::from(slice[0])),
        2 => {
            let arr = [slice[0], slice[1]];
            Ok(u32::from(match endian {
                Endianness::Little => u16::from_le_bytes(arr),
                Endianness::Big => u16::from_be_bytes(arr),
            }))
        }
        4 => {
            let arr = [slice[0], slice[1], slice[2], slice[3]];
            Ok(match endian {
                Endianness::Little => u32::from_le_bytes(arr),
                Endianness::Big => u32::from_be_bytes(arr),
            })
        }
        n => Err(format!("目标校验区间长度应为 1/2/4 字节，实际 {n} 字节")),
    }
}

pub fn evaluate_verify(
    dir: &VerifyDirective,
    bytes: &[u8],
    default_endian: Endianness,
) -> VerifyResult {
    let range = match resolve_slice_range(&dir.range, bytes.len()) {
        Ok(r) => r,
        Err(msg) => {
            return VerifyResult {
                algorithm: dir.algorithm.clone(),
                status: VerifyStatus::Error,
                width_bits: dir.custom_width.unwrap_or(16),
                range_start: 0,
                range_end: 0,
                target_start: None,
                target_end: None,
                computed: 0,
                computed_hex: "0x0".to_string(),
                expected: None,
                expected_hex: None,
                message: Some(msg),
            };
        }
    };

    let (computed, width_bits) = match compute_checksum(dir, &bytes[range.0..range.1]) {
        Ok(v) => v,
        Err(msg) => {
            return VerifyResult {
                algorithm: dir.algorithm.clone(),
                status: VerifyStatus::Error,
                width_bits: dir.custom_width.unwrap_or(16),
                range_start: range.0,
                range_end: range.1,
                target_start: None,
                target_end: None,
                computed: 0,
                computed_hex: "0x0".to_string(),
                expected: None,
                expected_hex: None,
                message: Some(msg),
            };
        }
    };

    let computed_hex = format_hex_width(computed, width_bits);

    let Some(ref target_expr) = dir.target else {
        return VerifyResult {
            algorithm: dir.algorithm.clone(),
            status: VerifyStatus::ComputedOnly,
            width_bits,
            range_start: range.0,
            range_end: range.1,
            target_start: None,
            target_end: None,
            computed,
            computed_hex,
            expected: None,
            expected_hex: None,
            message: None,
        };
    };

    let target_range = match resolve_slice_range(target_expr, bytes.len()) {
        Ok(r) => r,
        Err(msg) => {
            return VerifyResult {
                algorithm: dir.algorithm.clone(),
                status: VerifyStatus::Error,
                width_bits,
                range_start: range.0,
                range_end: range.1,
                target_start: None,
                target_end: None,
                computed,
                computed_hex,
                expected: None,
                expected_hex: None,
                message: Some(msg),
            };
        }
    };

    let endian = dir.endian.unwrap_or_else(|| {
        if dir.algorithm == "sum16-be" {
            Endianness::Big
        } else if dir.algorithm == "sum16-le" {
            Endianness::Little
        } else {
            default_endian
        }
    });

    match read_u32_with_endian(&bytes[target_range.0..target_range.1], endian) {
        Ok(expected) => {
            let expected_hex = format_hex_width(expected, width_bits);
            let status = if computed == expected {
                VerifyStatus::Pass
            } else {
                VerifyStatus::Fail
            };
            VerifyResult {
                algorithm: dir.algorithm.clone(),
                status,
                width_bits,
                range_start: range.0,
                range_end: range.1,
                target_start: Some(target_range.0),
                target_end: Some(target_range.1),
                computed,
                computed_hex,
                expected: Some(expected),
                expected_hex: Some(expected_hex),
                message: None,
            }
        }
        Err(msg) => VerifyResult {
            algorithm: dir.algorithm.clone(),
            status: VerifyStatus::Error,
            width_bits,
            range_start: range.0,
            range_end: range.1,
            target_start: Some(target_range.0),
            target_end: Some(target_range.1),
            computed,
            computed_hex,
            expected: None,
            expected_hex: None,
            message: Some(msg),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verifies_modbus_crc16_and_can_crc8() {
        // Standard Modbus RTU test vector: `01 03 00 00 00 0A` -> CRC16-Modbus = 0xCDC5 -> LE bytes C5 CD
        let frame = [0x01u8, 0x03, 0x00, 0x00, 0x00, 0x0A, 0xC5, 0xCD];
        let dir = VerifyDirective {
            algorithm: "crc16-modbus".to_string(),
            range: "0..-2".to_string(),
            target: Some("-2..".to_string()),
            endian: Some(Endianness::Little),
            custom_width: None,
            custom_poly: None,
            custom_init: None,
            custom_refin: None,
            custom_refout: None,
            custom_xorout: None,
        };
        let res = evaluate_verify(&dir, &frame, Endianness::Little);
        assert_eq!(res.status, VerifyStatus::Pass);
        assert_eq!(res.computed, 0xCDC5);

        // Sensirion / FOC CAN CRC-8 (poly 0x31, init 0xFF)
        let payload = [0x01u8, 0x02, 0xE8, 0x03, 0x00, 0x40, 0xF0];
        let dir_can = VerifyDirective {
            algorithm: "crc8-can".to_string(),
            range: "0..7".to_string(),
            target: None,
            endian: None,
            custom_width: None,
            custom_poly: None,
            custom_init: None,
            custom_refin: None,
            custom_refout: None,
            custom_xorout: None,
        };
        let mut expected = 0xFFu8;
        for b in payload {
            expected ^= b;
            for _ in 0..8 {
                expected = if (expected & 0x80) != 0 {
                    (expected << 1) ^ 0x31
                } else {
                    expected << 1
                };
            }
        }
        let res_can = evaluate_verify(&dir_can, &payload, Endianness::Little);
        assert_eq!(res_can.status, VerifyStatus::ComputedOnly);
        assert_eq!(res_can.computed, u32::from(expected));
    }

    #[test]
    fn custom_crc_matches_xmodem_vector() {
        let data = b"123456789";
        let dir = VerifyDirective {
            algorithm: "custom".to_string(),
            range: "0..9".to_string(),
            target: None,
            endian: None,
            custom_width: Some(16),
            custom_poly: Some(0x1021),
            custom_init: Some(0x0000),
            custom_refin: Some(false),
            custom_refout: Some(false),
            custom_xorout: Some(0x0000),
        };
        let res = evaluate_verify(&dir, data, Endianness::Big);
        assert_eq!(res.computed, 0x31C3);
    }
}
