//! Unpacker mapping decoupled `StructLayoutIr` (produced by `emde-code`) onto raw byte slices.

use crate::hex::convert::format_float_clean;
use crate::{Endianness, StructFieldIr, StructLayoutIr};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HexFieldKind {
    Scalar,
    Float,
    FixedPoint,
    Array,
    Bitfield,
    Group,
    Padding,
    Bytes,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HexFieldNode {
    pub id: String,
    pub name: String,
    pub type_label: String,
    pub kind: HexFieldKind,
    pub byte_start: usize,
    pub byte_end: usize,
    pub bit_offset: Option<usize>,
    pub bit_width: Option<usize>,
    pub color_index: usize,
    pub display_value: String,
    pub hex_value: Option<String>,
    pub raw_int: Option<i64>,
    pub truncated: bool,
    pub children: Vec<HexFieldNode>,
}

fn read_u64_le_or_be(slice: &[u8], endian: Endianness) -> u64 {
    let mut buf = [0u8; 8];
    let n = slice.len().min(8);
    match endian {
        Endianness::Little => {
            buf[..n].copy_from_slice(&slice[..n]);
            u64::from_le_bytes(buf)
        }
        Endianness::Big => {
            buf[8 - n..].copy_from_slice(&slice[..n]);
            u64::from_be_bytes(buf)
        }
    }
}

fn sign_extend(raw: u64, bits: usize) -> i64 {
    if bits == 0 || bits >= 64 {
        return raw as i64;
    }
    let shift = 64 - bits;
    ((raw << shift) as i64) >> shift
}

fn is_signed_c_type(type_name: &str) -> bool {
    let t = type_name.trim();
    if t.starts_with('u')
        || t.contains("unsigned")
        || t.contains("uint")
        || t == "size_t"
        || t == "bool"
        || t == "_Bool"
    {
        return false;
    }
    matches!(
        t,
        "int8_t"
            | "int16_t"
            | "int32_t"
            | "int64_t"
            | "i8"
            | "i16"
            | "i32"
            | "i64"
            | "int"
            | "short"
            | "long"
            | "long long"
            | "signed"
            | "signed char"
            | "intptr_t"
            | "ssize_t"
    ) || t.starts_with("signed ")
}

fn format_scalar_from_type(
    type_name: &str,
    slice: &[u8],
    endian: Endianness,
) -> (HexFieldKind, String, Option<String>, Option<i64>) {
    let t = type_name.trim();
    if (t == "float" || t == "f32") && slice.len() == 4 {
        let bits = read_u64_le_or_be(slice, endian) as u32;
        let v = f32::from_bits(bits);
        return (
            HexFieldKind::Float,
            format_float_clean(f64::from(v)),
            Some(format!("0x{bits:08X}")),
            None,
        );
    }
    if (t == "double" || t == "f64") && slice.len() == 8 {
        let bits = read_u64_le_or_be(slice, endian);
        let v = f64::from_bits(bits);
        return (
            HexFieldKind::Float,
            format_float_clean(v),
            Some(format!("0x{bits:016X}")),
            None,
        );
    }

    if matches!(slice.len(), 1 | 2 | 4 | 8) {
        let u = read_u64_le_or_be(slice, endian);
        let hex_w = slice.len() * 2;
        let hex_val = format!("0x{u:0hex_w$X}");
        if is_signed_c_type(t) {
            let s = sign_extend(u, slice.len() * 8);
            return (HexFieldKind::Scalar, s.to_string(), Some(hex_val), Some(s));
        }
        return (
            HexFieldKind::Scalar,
            u.to_string(),
            Some(hex_val),
            i64::try_from(u).ok(),
        );
    }

    let hex_preview = slice
        .iter()
        .take(16)
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(" ");
    let suffix = if slice.len() > 16 { " …" } else { "" };
    (
        HexFieldKind::Bytes,
        format!("[{} B] {hex_preview}{suffix}", slice.len()),
        None,
        None,
    )
}

fn unpack_field(
    idx: usize,
    field: &StructFieldIr,
    bytes: &[u8],
    endian: Endianness,
    color_idx: usize,
) -> HexFieldNode {
    let start = field.offset;
    let is_flexible = field.array_len == Some(0) && field.size == 0;
    let expected_end = if is_flexible {
        bytes.len().max(start)
    } else {
        start.saturating_add(field.size)
    };
    let actual_end = expected_end.min(bytes.len());
    let truncated = !is_flexible && expected_end > bytes.len();

    if field.is_padding {
        let pad_slice = if start < bytes.len() {
            &bytes[start..actual_end]
        } else {
            &[]
        };
        let preview = pad_slice
            .iter()
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(" ");
        return HexFieldNode {
            id: format!("sf-{idx}"),
            name: field.name.clone(),
            type_label: format!("padding ({} B)", field.size),
            kind: HexFieldKind::Padding,
            byte_start: start,
            byte_end: actual_end,
            bit_offset: None,
            bit_width: None,
            color_index: color_idx,
            display_value: if preview.is_empty() {
                "padding".to_string()
            } else {
                preview
            },
            hex_value: None,
            raw_int: None,
            truncated,
            children: Vec::new(),
        };
    }

    let slice = if start < bytes.len() {
        &bytes[start..actual_end]
    } else {
        &[]
    };

    // Bitfield member
    if let (Some(bit_off), Some(bit_w)) = (field.bit_offset, field.bit_width) {
        if truncated || slice.is_empty() {
            return HexFieldNode {
                id: format!("sf-{idx}"),
                name: field.name.clone(),
                type_label: format!("{} : {bit_w}", field.type_name),
                kind: HexFieldKind::Bitfield,
                byte_start: start,
                byte_end: actual_end,
                bit_offset: Some(bit_off),
                bit_width: Some(bit_w),
                color_index: color_idx,
                display_value: "〈字节不足〉".to_string(),
                hex_value: None,
                raw_int: None,
                truncated: true,
                children: Vec::new(),
            };
        }
        let unit = read_u64_le_or_be(slice, endian);
        let mask = if bit_w >= 64 {
            u64::MAX
        } else {
            (1u64 << bit_w) - 1
        };
        let extracted = (unit >> bit_off) & mask;
        let hex_v = format!("0x{extracted:X}");
        let disp = if is_signed_c_type(&field.type_name) {
            sign_extend(extracted, bit_w).to_string()
        } else {
            extracted.to_string()
        };
        return HexFieldNode {
            id: format!("sf-{idx}"),
            name: field.name.clone(),
            type_label: format!("{} : {bit_w}", field.type_name),
            kind: HexFieldKind::Bitfield,
            byte_start: start,
            byte_end: actual_end,
            bit_offset: Some(bit_off),
            bit_width: Some(bit_w),
            color_index: color_idx,
            display_value: disp,
            hex_value: Some(hex_v),
            raw_int: i64::try_from(extracted).ok(),
            truncated: false,
            children: Vec::new(),
        };
    }

    // Array member
    if let Some(arr_len) = field.array_len {
        let type_label = if arr_len == 0 {
            format!("{}[]", field.type_name)
        } else {
            format!("{}[{arr_len}]", field.type_name)
        };
        if slice.is_empty() {
            return HexFieldNode {
                id: format!("sf-{idx}"),
                name: field.name.clone(),
                type_label,
                kind: HexFieldKind::Array,
                byte_start: start,
                byte_end: actual_end,
                bit_offset: None,
                bit_width: None,
                color_index: color_idx,
                display_value: if truncated {
                    "〈字节不足〉".to_string()
                } else {
                    "[]".to_string()
                },
                hex_value: None,
                raw_int: None,
                truncated,
                children: Vec::new(),
            };
        }

        let preview = slice
            .iter()
            .take(16)
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(" ");
        let suffix = if slice.len() > 16 { " …" } else { "" };
        return HexFieldNode {
            id: format!("sf-{idx}"),
            name: field.name.clone(),
            type_label,
            kind: HexFieldKind::Array,
            byte_start: start,
            byte_end: actual_end,
            bit_offset: None,
            bit_width: None,
            color_index: color_idx,
            display_value: format!("{} B · {preview}{suffix}", slice.len()),
            hex_value: None,
            raw_int: None,
            truncated,
            children: Vec::new(),
        };
    }

    if truncated || slice.is_empty() {
        return HexFieldNode {
            id: format!("sf-{idx}"),
            name: field.name.clone(),
            type_label: field.type_name.clone(),
            kind: HexFieldKind::Scalar,
            byte_start: start,
            byte_end: actual_end,
            bit_offset: None,
            bit_width: None,
            color_index: color_idx,
            display_value: "〈字节不足〉".to_string(),
            hex_value: None,
            raw_int: None,
            truncated: true,
            children: Vec::new(),
        };
    }

    let (kind, display_value, hex_value, raw_int) =
        format_scalar_from_type(&field.type_name, slice, endian);
    HexFieldNode {
        id: format!("sf-{idx}"),
        name: field.name.clone(),
        type_label: field.type_name.clone(),
        kind,
        byte_start: start,
        byte_end: actual_end,
        bit_offset: None,
        bit_width: None,
        color_index: color_idx,
        display_value,
        hex_value,
        raw_int,
        truncated: false,
        children: Vec::new(),
    }
}

/// Unpack a byte slice using a decoupled `StructLayoutIr`.
pub fn unpack_struct_layout(
    layout: &StructLayoutIr,
    bytes: &[u8],
    endian_override: Option<Endianness>,
) -> (Vec<HexFieldNode>, Vec<String>) {
    let endian = endian_override.unwrap_or(layout.endian);
    let mut nodes = Vec::with_capacity(layout.fields.len());
    let mut warnings = Vec::new();
    let mut color_counter = 0usize;

    for (idx, field) in layout.fields.iter().enumerate() {
        let color_idx = if field.is_padding {
            0
        } else {
            let c = color_counter % 8;
            color_counter += 1;
            c
        };
        let node = unpack_field(idx, field, bytes, endian, color_idx);
        if node.truncated {
            warnings.push(format!(
                "字段 {}（offset {}，需 {} B）超出报文长度 {} B",
                field.name, field.offset, field.size, bytes.len()
            ));
        }
        nodes.push(node);
    }

    if bytes.len() > layout.total_size
        && !layout
            .fields
            .last()
            .is_some_and(|f| f.array_len == Some(0) && f.size == 0)
    {
        warnings.push(format!(
            "结构体 {} 总长 {} B，报文末尾多出 {} B 未映射字节",
            layout.name,
            layout.total_size,
            bytes.len() - layout.total_size
        ));
    }

    (nodes, warnings)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unpacks_packed_can_telemetry_struct() {
        let layout = StructLayoutIr {
            name: "CanTelemetryFrame_t".to_string(),
            total_size: 8,
            alignment: 1,
            endian: Endianness::Little,
            fields: vec![
                StructFieldIr {
                    name: "node_id".into(),
                    type_name: "uint8_t".into(),
                    offset: 0,
                    size: 1,
                    align: 1,
                    is_padding: false,
                    array_len: None,
                    bit_width: None,
                    bit_offset: None,
                },
                StructFieldIr {
                    name: "iq_ma".into(),
                    type_name: "int16_t".into(),
                    offset: 2,
                    size: 2,
                    align: 1,
                    is_padding: false,
                    array_len: None,
                    bit_width: None,
                    bit_offset: None,
                },
            ],
        };
        // node_id = 0x05, pad = 0x00, iq_ma = -250 (0xFF06 -> LE 06 FF)
        let bytes = [0x05u8, 0x00, 0x06, 0xFF, 0x00, 0x00, 0x00, 0x00];
        let (nodes, warnings) = unpack_struct_layout(&layout, &bytes, None);
        assert!(warnings.is_empty());
        assert_eq!(nodes[0].display_value, "5");
        assert_eq!(nodes[1].display_value, "-250");
        assert_eq!(nodes[1].hex_value.as_deref(), Some("0xFF06"));
    }
}
