//! Byte selection numeric conversion (unsigned/signed integers, IEEE 754 float/double, Q-format fixed point).

use crate::Endianness;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QFormatReadout {
    pub label: String,
    pub frac_bits: u8,
    pub value: f64,
    pub formatted: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HexSelectionInspection {
    pub offset: usize,
    pub length: usize,
    pub endian: Endianness,
    pub hex_bytes: String,
    pub binary_bits: String,
    pub u8_val: Option<u8>,
    pub i8_val: Option<i8>,
    pub u16_val: Option<u16>,
    pub i16_val: Option<i16>,
    pub u32_val: Option<u32>,
    pub i32_val: Option<i32>,
    pub u64_val: Option<String>,
    pub i64_val: Option<String>,
    pub f32_val: Option<String>,
    pub f64_val: Option<String>,
    pub q_formats: Vec<QFormatReadout>,
    pub ascii_preview: String,
}

pub fn format_float_clean(v: f64) -> String {
    if v.is_nan() {
        "NaN".to_string()
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "+Inf".to_string()
        } else {
            "-Inf".to_string()
        }
    } else if v == 0.0 {
        if v.is_sign_negative() {
            "-0.0".to_string()
        } else {
            "0.0".to_string()
        }
    } else if v.abs() >= 1e7 || v.abs() < 1e-4 {
        format!("{v:.6e}")
    } else {
        let s = format!("{v:.6}");
        let trimmed = s.trim_end_matches('0');
        if trimmed.ends_with('.') {
            format!("{trimmed}0")
        } else {
            trimmed.to_string()
        }
    }
}

pub fn decode_q_fixed(raw_signed: i64, frac_bits: u8) -> f64 {
    let scale = (1u64 << frac_bits) as f64;
    (raw_signed as f64) / scale
}

pub fn inspect_byte_selection(
    bytes: &[u8],
    offset: usize,
    endian: Endianness,
) -> HexSelectionInspection {
    let slice = &bytes[..bytes.len().min(8)];
    let hex_bytes = slice
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(" ");
    let binary_bits = slice
        .iter()
        .map(|b| format!("{b:08b}"))
        .collect::<Vec<_>>()
        .join(" ");
    let ascii_preview = slice
        .iter()
        .map(|&b| {
            if (0x20..=0x7E).contains(&b) {
                b as char
            } else {
                '.'
            }
        })
        .collect();

    let u8_val = slice.first().copied();
    let i8_val = u8_val.map(|v| v as i8);

    let (u16_val, i16_val) = if slice.len() >= 2 {
        let arr = [slice[0], slice[1]];
        let u = match endian {
            Endianness::Little => u16::from_le_bytes(arr),
            Endianness::Big => u16::from_be_bytes(arr),
        };
        (Some(u), Some(u as i16))
    } else {
        (None, None)
    };

    let (u32_val, i32_val, f32_val) = if slice.len() >= 4 {
        let arr = [slice[0], slice[1], slice[2], slice[3]];
        let u = match endian {
            Endianness::Little => u32::from_le_bytes(arr),
            Endianness::Big => u32::from_be_bytes(arr),
        };
        let f = f32::from_bits(u);
        (Some(u), Some(u as i32), Some(format_float_clean(f64::from(f))))
    } else {
        (None, None, None)
    };

    let (u64_val, i64_val, f64_val) = if slice.len() >= 8 {
        let arr = [
            slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
        ];
        let u = match endian {
            Endianness::Little => u64::from_le_bytes(arr),
            Endianness::Big => u64::from_be_bytes(arr),
        };
        let f = f64::from_bits(u);
        (
            Some(u.to_string()),
            Some((u as i64).to_string()),
            Some(format_float_clean(f)),
        )
    } else {
        (None, None, None)
    };

    let mut q_formats = Vec::new();
    if let Some(v) = i8_val {
        let q7 = decode_q_fixed(i64::from(v), 7);
        q_formats.push(QFormatReadout {
            label: "Q7 (i8)".to_string(),
            frac_bits: 7,
            value: q7,
            formatted: format_float_clean(q7),
        });
    }
    if let Some(v) = i16_val {
        for (label, fb) in [("Q12 (i16)", 12), ("Q15 (i16)", 15)] {
            let val = decode_q_fixed(i64::from(v), fb);
            q_formats.push(QFormatReadout {
                label: label.to_string(),
                frac_bits: fb,
                value: val,
                formatted: format_float_clean(val),
            });
        }
    }
    if let Some(v) = i32_val {
        for (label, fb) in [("Q16.16 (i32)", 16), ("Q24 (i32)", 24), ("Q31 (i32)", 31)] {
            let val = decode_q_fixed(i64::from(v), fb);
            q_formats.push(QFormatReadout {
                label: label.to_string(),
                frac_bits: fb,
                value: val,
                formatted: format_float_clean(val),
            });
        }
    }

    HexSelectionInspection {
        offset,
        length: slice.len(),
        endian,
        hex_bytes,
        binary_bits,
        u8_val,
        i8_val,
        u16_val,
        i16_val,
        u32_val,
        i32_val,
        u64_val,
        i64_val,
        f32_val,
        f64_val,
        q_formats,
        ascii_preview,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_ieee754_and_q15() {
        // 1.0f32 in big-endian: 3F 80 00 00
        let res = inspect_byte_selection(&[0x3F, 0x80, 0x00, 0x00], 8, Endianness::Big);
        assert_eq!(res.f32_val.as_deref(), Some("1.0"));
        assert_eq!(res.u32_val, Some(0x3F80_0000));

        // Q15 half = 0x4000 (16384 / 32768 = 0.5) LE -> [0x00, 0x40]
        let q = inspect_byte_selection(&[0x00, 0x40], 0, Endianness::Little);
        let q15 = q.q_formats.iter().find(|r| r.frac_bits == 15).unwrap();
        assert!((q15.value - 0.5).abs() < 1e-9);
    }
}
