//! Defensive lightweight parser for legacy EasyEDA Pro v1 (`.epro`) ZIP archives
//! (`project.json` + JSON-lines `*.esch` / `*.epcb` sheets).

use crate::eda::{
    build_nets_from_components, EdaComponent, EdaPinConnection, EdaProjectIndex, EdaSheetSummary,
};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::Read;
use std::path::Path;
use zip::ZipArchive;

pub fn parse_epro_file(
    path: &Path,
    rel_path: &str,
    abs_path: &str,
) -> Result<EdaProjectIndex, String> {
    let file = File::open(path).map_err(|e| format!("打开 .epro 文件失败：{e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("解析 .epro ZIP 容器失败：{e}"))?;

    let mut project_name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Project")
        .to_string();
    let mut sheets: Vec<EdaSheetSummary> = Vec::new();
    let mut comp_map: BTreeMap<String, EdaComponent> = BTreeMap::new();
    let mut warnings: Vec<String> = Vec::new();

    for i in 0..archive.len() {
        let Ok(mut entry) = archive.by_index(i) else {
            continue;
        };
        let name = entry.name().to_string();
        let lower = name.to_ascii_lowercase();
        if lower == "project.json" || lower.ends_with("/project.json") {
            let mut s = String::new();
            if entry.read_to_string(&mut s).is_ok() {
                if let Ok(v) = serde_json::from_str::<Value>(&s) {
                    if let Some(title) = v
                        .get("config")
                        .and_then(|c| c.get("title"))
                        .or_else(|| v.get("title"))
                        .and_then(Value::as_str)
                    {
                        if !title.trim().is_empty() {
                            project_name = title.trim().to_string();
                        }
                    }
                }
            }
        } else if lower.ends_with(".esch") || lower.ends_with(".epcb") {
            let mut s = String::new();
            if entry.read_to_string(&mut s).is_err() {
                continue;
            }
            let doc_type = if lower.ends_with(".epcb") { "PCB" } else { "SCH_PAGE" };
            let title = Path::new(&name)
                .file_stem()
                .and_then(|st| st.to_str())
                .unwrap_or(doc_type)
                .to_string();
            sheets.push(EdaSheetSummary {
                id: name.clone(),
                title: title.clone(),
                doc_type: doc_type.to_string(),
            });
            parse_epro_jsonl(&s, &title, &mut comp_map, &mut warnings);
        }
    }

    let components: Vec<EdaComponent> = comp_map.into_values().collect();
    let nets = build_nets_from_components(&components);
    let id = format!(
        "eda:{}",
        rel_path
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect::<String>()
    );

    Ok(EdaProjectIndex {
        id,
        name: project_name,
        format: "epro".to_string(),
        rel_path: rel_path.to_string(),
        abs_path: abs_path.to_string(),
        sheets,
        components,
        nets,
        warnings,
    })
}

fn parse_epro_jsonl(
    content: &str,
    sheet_title: &str,
    comp_map: &mut BTreeMap<String, EdaComponent>,
    warnings: &mut Vec<String>,
) {
    let mut comp_ids: HashMap<String, (Option<f64>, Option<f64>)> = HashMap::new();
    let mut attrs: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut pads: HashMap<String, Vec<EdaPinConnection>> = HashMap::new();
    let mut bad = 0usize;

    for raw in content.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(trimmed) else {
            bad += 1;
            continue;
        };
        let Some(tag) = arr.first().and_then(Value::as_str) else {
            continue;
        };
        match tag {
            "COMPONENT" => {
                if let Some(id) = arr.get(1).and_then(Value::as_str) {
                    let x = arr.get(3).and_then(Value::as_f64);
                    let y = arr.get(4).and_then(Value::as_f64);
                    comp_ids.insert(id.to_string(), (x, y));
                }
            }
            "ATTR" => {
                if let (Some(parent), Some(key)) = (
                    arr.get(2).and_then(Value::as_str),
                    arr.get(3).and_then(Value::as_str),
                ) {
                    if let Some(val) = arr.get(4).and_then(|v| match v {
                        Value::String(s) => Some(s.clone()),
                        Value::Number(n) => Some(n.to_string()),
                        _ => None,
                    }) {
                        attrs
                            .entry(parent.to_string())
                            .or_default()
                            .insert(key.to_string(), val);
                    }
                }
            }
            "PAD" => {
                // ["PAD", id, parentId, netName, layer, padNum, ...]
                if let (Some(parent), Some(net), Some(num)) = (
                    arr.get(2).and_then(Value::as_str),
                    arr.get(3).and_then(Value::as_str),
                    arr.get(5).and_then(Value::as_str),
                ) {
                    pads.entry(parent.to_string())
                        .or_default()
                        .push(EdaPinConnection {
                            pin_number: num.to_string(),
                            pin_name: num.to_string(),
                            net_name: if net.trim().is_empty() {
                                None
                            } else {
                                Some(net.trim().to_string())
                            },
                        });
                }
            }
            _ => {}
        }
    }

    if bad > 0 {
        warnings.push(format!("{sheet_title}：跳过 {bad} 行非 JSON 数组记录"));
    }

    for (cid, (x, y)) in comp_ids {
        let Some(amap) = attrs.get(&cid) else {
            continue;
        };
        let designator = amap
            .get("Designator")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if designator.is_empty() || designator.ends_with('?') {
            continue;
        }
        let value = amap
            .get("Value")
            .or_else(|| amap.get("Name"))
            .cloned()
            .unwrap_or_default();
        let mfg = amap.get("Manufacturer Part").cloned().filter(|s| !s.is_empty());
        let footprint = amap.get("Footprint").cloned().unwrap_or_default();
        let device_name = mfg.clone().unwrap_or_else(|| value.clone());
        let pins = pads.remove(&cid).unwrap_or_default();

        comp_map
            .entry(designator.to_ascii_uppercase())
            .or_insert_with(|| EdaComponent {
                designator,
                value,
                device_name,
                footprint,
                manufacturer_part: mfg,
                supplier_part: amap.get("Supplier Part").cloned().filter(|s| !s.is_empty()),
                sheet_title: Some(sheet_title.to_string()),
                x,
                y,
                pins,
            });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    #[test]
    fn parses_minimal_epro_zip_archive() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("power_stage.epro");
        {
            let file = File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            zw.start_file("project.json", opts).unwrap();
            zw.write_all(br#"{"config":{"title":"FOC_Power_v1"}}"#)
                .unwrap();
            zw.start_file("SHEET/main.esch", opts).unwrap();
            zw.write_all(
                [
                    r#"["COMPONENT","c1","sym",100,200]"#,
                    r#"["ATTR","a1","c1","Designator","U1"]"#,
                    r#"["ATTR","a2","c1","Value","STM32F407VGT6"]"#,
                    r#"["ATTR","a3","c1","Footprint","LQFP-100"]"#,
                    r#"["PAD","p1","c1","PWM_UH","1","67"]"#,
                    r#"["PAD","p2","c1","GND","1","10"]"#,
                ]
                .join("\n")
                .as_bytes(),
            )
            .unwrap();
            zw.finish().unwrap();
        }

        let idx = parse_epro_file(&zip_path, "hardware/power_stage.epro", "/abs/power_stage.epro")
            .expect("parses .epro");
        assert_eq!(idx.name, "FOC_Power_v1");
        assert_eq!(idx.format, "epro");
        assert_eq!(idx.sheets.len(), 1);
        assert_eq!(idx.components.len(), 1);
        assert_eq!(idx.components[0].designator, "U1");
        assert_eq!(idx.components[0].pins.len(), 2);
        assert!(idx.nets.iter().any(|n| n.name == "PWM_UH"));
    }
}
