//! Parser for EasyEDA Pro `.enet` JSON netlist exports (stable fallback alongside `.epro2`/`.epro`).

use crate::eda::{
    build_nets_from_components, EdaComponent, EdaNet, EdaNetEndpoint, EdaPinConnection,
    EdaProjectIndex, EdaSheetSummary,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

fn str_prop(props: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    for &k in keys {
        if let Some(v) = props.get(k) {
            if let Some(s) = v.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            }
        }
    }
    None
}

pub fn parse_enet_file(
    path: &Path,
    rel_path: &str,
    abs_path: &str,
) -> Result<EdaProjectIndex, String> {
    let raw = emde_core::fs::read_text_auto_encoding(path)
        .map_err(|e| format!("读取 .enet 网表失败：{e}"))?;
    let name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Netlist")
        .to_string();
    parse_enet_json(&raw, &name, rel_path, abs_path)
}

pub fn parse_enet_json(
    raw: &str,
    project_name: &str,
    rel_path: &str,
    abs_path: &str,
) -> Result<EdaProjectIndex, String> {
    let root: Value =
        serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|e| format!("解析 .enet JSON 失败：{e}"))?;
    let mut comp_map: BTreeMap<String, EdaComponent> = BTreeMap::new();
    let mut warnings: Vec<String> = Vec::new();

    // Schema variant A: `{ "components": { "<id>": { "props": { "Designator": "U1", ... }, "pins": { "1": "VCC" } } } }`
    if let Some(Value::Object(comps)) = root.get("components").or_else(|| root.get("parts")) {
        for (fallback_key, item) in comps {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let props = obj
                .get("props")
                .or_else(|| obj.get("attributes"))
                .and_then(Value::as_object)
                .unwrap_or(obj);

            let designator = str_prop(props, &["Designator", "designator", "ref"])
                .unwrap_or_else(|| fallback_key.clone());
            if designator.trim().is_empty() {
                continue;
            }
            let value = str_prop(props, &["Value", "value", "Name", "name"]).unwrap_or_default();
            let device_name = str_prop(
                props,
                &["DeviceName", "Device", "Manufacturer Part", "Name", "Value"],
            )
            .unwrap_or_else(|| value.clone());
            let footprint =
                str_prop(props, &["Footprint", "FootprintName", "footprint"]).unwrap_or_default();
            let mfg = str_prop(props, &["Manufacturer Part", "MPN", "manufacturerPart"]);
            let sup = str_prop(props, &["Supplier Part", "LCSC", "supplierPart"]);
            let sheet_title = str_prop(props, &["Sheet", "sheet", "sheetTitle"]);

            let mut pins: Vec<EdaPinConnection> = Vec::new();
            if let Some(Value::Object(pin_obj)) = obj.get("pins") {
                for (pnum, pval) in pin_obj {
                    let (pin_name, net_name) = match pval {
                        Value::String(net) => {
                            let trimmed = net.trim();
                            (
                                pnum.clone(),
                                if trimmed.is_empty() {
                                    None
                                } else {
                                    Some(trimmed.to_string())
                                },
                            )
                        }
                        Value::Object(po) => {
                            let pname = str_prop(po, &["name", "pinName"])
                                .unwrap_or_else(|| pnum.clone());
                            let net = str_prop(po, &["net", "netName"]);
                            (pname, net)
                        }
                        _ => (pnum.clone(), None),
                    };
                    pins.push(EdaPinConnection {
                        pin_number: pnum.clone(),
                        pin_name,
                        net_name,
                    });
                }
            }
            pins.sort_by(|a, b| a.pin_number.cmp(&b.pin_number));

            comp_map.insert(
                designator.to_ascii_uppercase(),
                EdaComponent {
                    designator,
                    value,
                    device_name,
                    footprint,
                    manufacturer_part: mfg,
                    supplier_part: sup,
                    sheet_title,
                    x: None,
                    y: None,
                    pins,
                },
            );
        }
    }

    // Schema variant B: explicit top-level `nets: { "NET_NAME": ["U1.1", "R1.2"] }`
    let mut explicit_nets: Vec<EdaNet> = Vec::new();
    if let Some(Value::Object(nets_obj)) = root.get("nets") {
        for (net_name, list) in nets_obj {
            let mut endpoints = Vec::new();
            if let Some(arr) = list.as_array() {
                for item in arr {
                    let Some(s) = item.as_str() else {
                        continue;
                    };
                    if let Some((des, pin)) = s.split_once('.') {
                        let des_t = des.trim();
                        let pin_t = pin.trim();
                        if !des_t.is_empty() && !pin_t.is_empty() {
                            let pin_name = comp_map
                                .get(&des_t.to_ascii_uppercase())
                                .and_then(|c| {
                                    c.pins
                                        .iter()
                                        .find(|p| p.pin_number.eq_ignore_ascii_case(pin_t))
                                        .map(|p| p.pin_name.clone())
                                })
                                .unwrap_or_else(|| pin_t.to_string());
                            endpoints.push(EdaNetEndpoint {
                                designator: des_t.to_string(),
                                pin_number: pin_t.to_string(),
                                pin_name,
                            });
                            // Backfill missing net onto component pin
                            if let Some(comp) = comp_map.get_mut(&des_t.to_ascii_uppercase()) {
                                if let Some(existing_pin) = comp
                                    .pins
                                    .iter_mut()
                                    .find(|p| p.pin_number.eq_ignore_ascii_case(pin_t))
                                {
                                    if existing_pin.net_name.is_none() {
                                        existing_pin.net_name = Some(net_name.clone());
                                    }
                                } else {
                                    comp.pins.push(EdaPinConnection {
                                        pin_number: pin_t.to_string(),
                                        pin_name: pin_t.to_string(),
                                        net_name: Some(net_name.clone()),
                                    });
                                }
                            }
                        }
                    }
                }
            }
            explicit_nets.push(EdaNet {
                name: net_name.clone(),
                endpoints,
            });
        }
    }

    if comp_map.is_empty() && explicit_nets.is_empty() {
        warnings.push("未在 .enet 网表中识别到器件或网络条目".to_string());
    }

    let components: Vec<EdaComponent> = comp_map.into_values().collect();
    let nets = if !explicit_nets.is_empty() {
        explicit_nets
    } else {
        build_nets_from_components(&components)
    };
    let title = root
        .get("project")
        .or_else(|| root.get("title"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(project_name)
        .to_string();

    let id = format!(
        "eda:{}",
        rel_path
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect::<String>()
    );

    Ok(EdaProjectIndex {
        id,
        name: title.clone(),
        format: "enet".to_string(),
        rel_path: rel_path.to_string(),
        abs_path: abs_path.to_string(),
        sheets: vec![EdaSheetSummary {
            id: "netlist".to_string(),
            title: format!("{title} (Netlist)"),
            doc_type: "NETLIST".to_string(),
        }],
        components,
        nets,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_easyeda_pro_enet_netlist() {
        let json = r#"{
  "version": "2.0.0",
  "project": "STM32F407_FOC_Power",
  "components": {
    "U1": {
      "props": {
        "Designator": "U1",
        "DeviceName": "STM32F407VGT6",
        "Footprint": "LQFP-100",
        "Value": "STM32F407VGT6"
      },
      "pins": {
        "67": { "name": "PA8", "net": "PWM_UH" },
        "51": { "name": "PB12", "net": "FOC_BKIN" }
      }
    },
    "U2": {
      "props": { "Designator": "U2", "Value": "DRV8301" },
      "pins": { "12": "PWM_UH", "20": "FOC_BKIN" }
    }
  }
}"#;
        let idx = parse_enet_json(json, "foc", "hw/foc.enet", "/abs/foc.enet").unwrap();
        assert_eq!(idx.components.len(), 2);
        assert_eq!(idx.nets.len(), 2);
        let pwm = idx.nets.iter().find(|n| n.name == "PWM_UH").unwrap();
        assert_eq!(pwm.endpoints.len(), 2);
    }
}
