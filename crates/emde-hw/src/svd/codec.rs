//! Zero-dependency, bounds-checked compact binary cache codec for `SvdChipIndex`.
//!
//! Key performance properties:
//! - Borrows `&SvdChipIndex` directly during encoding (zero `index.clone()`).
//! - Deduplicates `Arc<Vec<SvdRegisterTemplate>>` by pointer identity so `derivedFrom`
//!   peripherals (e.g. STM32 `GPIOA..K`, `TIM2..14`) serialize their register tree ONCE.
//! - Restores shared `Arc` register templates directly on decode, cutting both disk
//!   footprint and RAM usage by 3–10× compared to uncompressed JSON envelopes.

use super::{SvdAccess, SvdChipIndex, SvdEnumValue, SvdField, SvdPeripheral, SvdRegisterTemplate};
use std::collections::HashMap;
use std::sync::Arc;

const MAGIC: &[u8; 4] = b"ESVD";
pub(super) const SVD_BIN_CACHE_VERSION: u32 = 2;

fn access_to_u8(acc: SvdAccess) -> u8 {
    match acc {
        SvdAccess::ReadOnly => 0,
        SvdAccess::WriteOnly => 1,
        SvdAccess::ReadWrite => 2,
        SvdAccess::WriteOnce => 3,
        SvdAccess::ReadWriteOnce => 4,
    }
}

fn u8_to_access(b: u8) -> Option<SvdAccess> {
    match b {
        0 => Some(SvdAccess::ReadOnly),
        1 => Some(SvdAccess::WriteOnly),
        2 => Some(SvdAccess::ReadWrite),
        3 => Some(SvdAccess::WriteOnce),
        4 => Some(SvdAccess::ReadWriteOnce),
        _ => None,
    }
}

fn put_varint(buf: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        buf.push(((v as u8) & 0x7F) | 0x80);
        v >>= 7;
    }
    buf.push(v as u8);
}

fn put_str(buf: &mut Vec<u8>, s: &str) {
    put_varint(buf, s.len() as u64);
    buf.extend_from_slice(s.as_bytes());
}

fn put_opt_str(buf: &mut Vec<u8>, s: Option<&str>) {
    match s {
        Some(val) => {
            buf.push(1);
            put_str(buf, val);
        }
        None => buf.push(0),
    }
}

pub(super) fn encode_svd_cache(
    mtime_nanos: u128,
    file_size: u64,
    chip: &SvdChipIndex,
) -> Vec<u8> {
    let mut templates: Vec<&[SvdRegisterTemplate]> = Vec::new();
    let mut ptr_to_idx: HashMap<usize, usize> = HashMap::new();
    let mut periph_tpl_indices: Vec<usize> = Vec::with_capacity(chip.peripherals.len());

    for p in &chip.peripherals {
        let ptr = Arc::as_ptr(&p.registers) as usize;
        let idx = *ptr_to_idx.entry(ptr).or_insert_with(|| {
            let next = templates.len();
            templates.push(p.registers.as_slice());
            next
        });
        periph_tpl_indices.push(idx);
    }

    let mut buf = Vec::with_capacity(64 * 1024);
    buf.extend_from_slice(MAGIC);
    buf.extend_from_slice(&SVD_BIN_CACHE_VERSION.to_le_bytes());
    buf.extend_from_slice(&mtime_nanos.to_le_bytes());
    buf.extend_from_slice(&file_size.to_le_bytes());

    put_str(&mut buf, &chip.chip_name);
    put_opt_str(&mut buf, chip.description.as_deref());
    put_opt_str(&mut buf, chip.cpu_name.as_deref());

    put_varint(&mut buf, templates.len() as u64);
    for regs in templates {
        put_varint(&mut buf, regs.len() as u64);
        for r in regs {
            put_str(&mut buf, &r.name);
            put_opt_str(&mut buf, r.description.as_deref());
            put_varint(&mut buf, r.address_offset);
            put_varint(&mut buf, u64::from(r.size_bits));
            put_varint(&mut buf, r.reset_value);
            buf.push(access_to_u8(r.access));

            put_varint(&mut buf, r.fields.len() as u64);
            for f in &r.fields {
                put_str(&mut buf, &f.name);
                put_varint(&mut buf, u64::from(f.bit_offset));
                put_varint(&mut buf, u64::from(f.bit_width));
                put_opt_str(&mut buf, f.description.as_deref());
                match f.access {
                    None => buf.push(0),
                    Some(acc) => buf.push(access_to_u8(acc) + 1),
                }
                put_varint(&mut buf, f.enumerated_values.len() as u64);
                for ev in &f.enumerated_values {
                    put_str(&mut buf, &ev.name);
                    put_varint(&mut buf, ev.value);
                    put_opt_str(&mut buf, ev.description.as_deref());
                }
            }
        }
    }

    put_varint(&mut buf, chip.peripherals.len() as u64);
    for (p, tpl_idx) in chip.peripherals.iter().zip(periph_tpl_indices) {
        put_str(&mut buf, &p.name);
        put_opt_str(&mut buf, p.group_name.as_deref());
        put_opt_str(&mut buf, p.description.as_deref());
        put_varint(&mut buf, p.base_address);
        put_varint(&mut buf, tpl_idx as u64);
    }

    buf
}

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(n)?;
        if end > self.data.len() {
            return None;
        }
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Some(slice)
    }

    fn u8(&mut self) -> Option<u8> {
        self.take(1).map(|s| s[0])
    }

    fn varint(&mut self) -> Option<u64> {
        let mut out = 0u64;
        let mut shift = 0u32;
        for _ in 0..10 {
            let b = self.u8()?;
            out |= u64::from(b & 0x7F) << shift;
            if (b & 0x80) == 0 {
                return Some(out);
            }
            shift += 7;
        }
        None
    }

    fn string(&mut self) -> Option<String> {
        let len = usize::try_from(self.varint()?).ok()?;
        let bytes = self.take(len)?;
        std::str::from_utf8(bytes).ok().map(ToString::to_string)
    }

    fn opt_string(&mut self) -> Option<Option<String>> {
        match self.u8()? {
            0 => Some(None),
            1 => self.string().map(Some),
            _ => None,
        }
    }
}

/// Decode a compact binary cache file if and only if its magic, version, `mtime_nanos`,
/// and `file_size` match exactly. Returns `None` on mismatch or corruption so caller falls back to XML.
pub(super) fn decode_svd_cache(
    bytes: &[u8],
    expected_mtime: u128,
    expected_size: u64,
) -> Option<SvdChipIndex> {
    let mut r = Reader::new(bytes);
    if r.take(4)? != MAGIC {
        return None;
    }
    let version = u32::from_le_bytes(r.take(4)?.try_into().ok()?);
    if version != SVD_BIN_CACHE_VERSION {
        return None;
    }
    let mtime = u128::from_le_bytes(r.take(16)?.try_into().ok()?);
    let file_size = u64::from_le_bytes(r.take(8)?.try_into().ok()?);
    if mtime != expected_mtime || file_size != expected_size {
        return None;
    }

    let chip_name = r.string()?;
    let description = r.opt_string()?;
    let cpu_name = r.opt_string()?;

    let tpl_count = usize::try_from(r.varint()?).ok()?;
    let mut templates: Vec<Arc<Vec<SvdRegisterTemplate>>> = Vec::with_capacity(tpl_count.min(4096));
    for _ in 0..tpl_count {
        let reg_count = usize::try_from(r.varint()?).ok()?;
        let mut regs = Vec::with_capacity(reg_count.min(4096));
        for _ in 0..reg_count {
            let name = r.string()?;
            let desc = r.opt_string()?;
            let address_offset = r.varint()?;
            let size_bits = u32::try_from(r.varint()?).ok()?;
            let reset_value = r.varint()?;
            let access = u8_to_access(r.u8()?)?;

            let field_count = usize::try_from(r.varint()?).ok()?;
            let mut fields = Vec::with_capacity(field_count.min(256));
            for _ in 0..field_count {
                let fname = r.string()?;
                let bit_offset = u32::try_from(r.varint()?).ok()?;
                let bit_width = u32::try_from(r.varint()?).ok()?;
                let fdesc = r.opt_string()?;
                let facc = match r.u8()? {
                    0 => None,
                    v => Some(u8_to_access(v - 1)?),
                };
                let enum_count = usize::try_from(r.varint()?).ok()?;
                let mut enumerated_values = Vec::with_capacity(enum_count.min(512));
                for _ in 0..enum_count {
                    let ename = r.string()?;
                    let evalue = r.varint()?;
                    let edesc = r.opt_string()?;
                    enumerated_values.push(SvdEnumValue {
                        name: ename,
                        value: evalue,
                        description: edesc,
                    });
                }
                fields.push(SvdField {
                    name: fname,
                    bit_offset,
                    bit_width,
                    description: fdesc,
                    access: facc,
                    enumerated_values,
                });
            }

            regs.push(SvdRegisterTemplate {
                name,
                description: desc,
                address_offset,
                size_bits,
                reset_value,
                access,
                fields,
            });
        }
        templates.push(Arc::new(regs));
    }

    let periph_count = usize::try_from(r.varint()?).ok()?;
    let mut peripherals = Vec::with_capacity(periph_count.min(4096));
    for _ in 0..periph_count {
        let name = r.string()?;
        let group_name = r.opt_string()?;
        let desc = r.opt_string()?;
        let base_address = r.varint()?;
        let tpl_idx = usize::try_from(r.varint()?).ok()?;
        let registers = Arc::clone(templates.get(tpl_idx)?);
        peripherals.push(SvdPeripheral {
            name,
            group_name,
            description: desc,
            base_address,
            registers,
        });
    }

    if r.pos != bytes.len() {
        return None;
    }

    Some(SvdChipIndex {
        chip_name,
        description,
        cpu_name,
        peripherals,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_chip() -> SvdChipIndex {
        let shared_regs = Arc::new(vec![SvdRegisterTemplate {
            name: "CR1".to_string(),
            description: Some("Control register 1".to_string()),
            address_offset: 0x00,
            size_bits: 32,
            reset_value: 0x0000_0001,
            access: SvdAccess::ReadWrite,
            fields: vec![SvdField {
                name: "EN".to_string(),
                bit_offset: 0,
                bit_width: 1,
                description: Some("Enable".to_string()),
                access: Some(SvdAccess::ReadWrite),
                enumerated_values: vec![
                    SvdEnumValue {
                        name: "Disabled".to_string(),
                        value: 0,
                        description: None,
                    },
                    SvdEnumValue {
                        name: "Enabled".to_string(),
                        value: 1,
                        description: Some("Peripheral enabled".to_string()),
                    },
                ],
            }],
        }]);
        SvdChipIndex {
            chip_name: "STM32F407".to_string(),
            description: Some("Test MCU".to_string()),
            cpu_name: Some("CM4".to_string()),
            peripherals: vec![
                SvdPeripheral {
                    name: "TIM1".to_string(),
                    group_name: Some("TIM".to_string()),
                    description: None,
                    base_address: 0x4001_0000,
                    registers: Arc::clone(&shared_regs),
                },
                SvdPeripheral {
                    name: "TIM8".to_string(),
                    group_name: Some("TIM".to_string()),
                    description: None,
                    base_address: 0x4001_0400,
                    registers: shared_regs,
                },
            ],
        }
    }

    #[test]
    fn roundtrips_svd_cache_and_deduplicates_shared_templates() {
        let chip = sample_chip();
        let bytes = encode_svd_cache(123_456_789, 4096, &chip);
        let decoded = decode_svd_cache(&bytes, 123_456_789, 4096).expect("valid cache decodes");
        assert_eq!(decoded.chip_name, "STM32F407");
        assert_eq!(decoded.peripherals.len(), 2);
        assert!(Arc::ptr_eq(
            &decoded.peripherals[0].registers,
            &decoded.peripherals[1].registers
        ));
        assert_eq!(decoded.peripherals[0].registers[0].fields[0].enumerated_values.len(), 2);

        // Reject stale mtime, stale file size, and truncated payloads safely
        assert!(decode_svd_cache(&bytes, 999, 4096).is_none());
        assert!(decode_svd_cache(&bytes, 123_456_789, 2048).is_none());
        assert!(decode_svd_cache(&bytes[..bytes.len() - 3], 123_456_789, 4096).is_none());
    }
}
