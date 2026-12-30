//! Explicit HW-SW Pin Contract Verification for Engineering Proofread mode.
//!
//! Scans explicitly declared pin-mapping Markdown tables (containing Designator + Pin + Net/Macro
//! columns, or preceded by `<!-- emde:hw-contract -->`), verifies each row against the loaded
//! `EdaRegistry` schematic/netlist connectivity and firmware C macro definitions, and reports
//! concrete mismatches without fuzzy false-positive guessing.

use crate::eda::EdaRegistry;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HwContractFinding {
    pub line: usize,
    pub severity: String, // "error" | "warning"
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Default)]
struct TableColumns {
    designator: Option<usize>,
    pin: Option<usize>,
    net: Option<usize>,
    macro_col: Option<usize>,
}

fn split_md_table_row(line: &str) -> Option<Vec<String>> {
    let t = line.trim();
    if !t.contains('|') {
        return None;
    }
    let trimmed = t.trim_matches('|');
    let cells: Vec<String> = trimmed
        .split('|')
        .map(|c| c.trim().trim_matches('`').trim().to_string())
        .collect();
    if cells.len() < 2 {
        return None;
    }
    Some(cells)
}

fn is_separator_row(cells: &[String]) -> bool {
    cells.iter().all(|c| {
        let t = c.trim();
        !t.is_empty() && t.chars().all(|ch| matches!(ch, '-' | ':' | ' '))
    })
}

fn detect_contract_columns(header: &[String]) -> Option<TableColumns> {
    let mut cols = TableColumns::default();
    for (idx, cell) in header.iter().enumerate() {
        let h = cell.trim().to_ascii_lowercase();
        if cols.designator.is_none()
            && (h.contains("位号")
                || h.contains("器件")
                || h == "ref"
                || h == "designator"
                || h == "component"
                || h == "part")
        {
            cols.designator = Some(idx);
        } else if cols.pin.is_none()
            && (h.contains("引脚") || h.contains("管脚") || h == "pin" || h == "gpio")
        {
            cols.pin = Some(idx);
        } else if cols.net.is_none()
            && (h.contains("网络") || h == "net" || h == "signal" || h.contains("信号"))
        {
            cols.net = Some(idx);
        } else if cols.macro_col.is_none()
            && (h.contains("宏") || h.contains("macro") || h.contains("固件") || h.contains("define"))
        {
            cols.macro_col = Some(idx);
        }
    }
    // Require explicit Designator + Pin + (Net or Macro) to avoid false positives on unrelated tables
    if cols.designator.is_some()
        && cols.pin.is_some()
        && (cols.net.is_some() || cols.macro_col.is_some())
    {
        Some(cols)
    } else {
        None
    }
}

/// Cheap pre-scan returning `(has_contract_table, has_macro_column)` so callers can short-circuit
/// before loading `EdaRegistry` or scanning workspace C macros on ordinary Markdown documents.
pub fn markdown_has_hw_contract_candidate(markdown: &str) -> (bool, bool) {
    if !markdown.contains('|') {
        return (false, false);
    }
    let lines: Vec<&str> = markdown.lines().collect();
    let mut i = 0usize;
    let mut in_fence = false;
    let mut has_table = false;
    let mut has_macro_col = false;
    while i < lines.len() {
        let trimmed = lines[i].trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            i += 1;
            continue;
        }
        if !in_fence && i + 1 < lines.len() {
            if let (Some(header), Some(sep)) =
                (split_md_table_row(lines[i]), split_md_table_row(lines[i + 1]))
            {
                if is_separator_row(&sep) {
                    if let Some(cols) = detect_contract_columns(&header) {
                        has_table = true;
                        if cols.macro_col.is_some() {
                            has_macro_col = true;
                            break;
                        }
                    }
                }
            }
        }
        i += 1;
    }
    (has_table, has_macro_col)
}

/// Verify explicit pin-contract Markdown tables against `EdaRegistry` and optional C macro map
/// (`macro_name -> macro_body`).
pub fn verify_markdown_hw_contracts(
    markdown: &str,
    registry: &EdaRegistry,
    c_macros: &HashMap<String, String>,
) -> Vec<HwContractFinding> {
    verify_markdown_hw_contracts_with_lookup(
        markdown,
        registry,
        !c_macros.is_empty(),
        |name| c_macros.contains_key(name),
    )
}

/// Zero-copy variant accepting a macro-existence predicate so callers can query shared
/// `Arc<HashMap<String, MacroDef>>` directly without cloning workspace macros.
pub fn verify_markdown_hw_contracts_with_lookup<F>(
    markdown: &str,
    registry: &EdaRegistry,
    has_macros: bool,
    has_macro: F,
) -> Vec<HwContractFinding>
where
    F: Fn(&str) -> bool,
{
    if registry.is_empty() {
        return Vec::new();
    }

    let mut findings = Vec::new();
    let lines: Vec<&str> = markdown.lines().collect();
    let mut i = 0usize;
    let mut in_fence = false;

    while i < lines.len() {
        let trimmed = lines[i].trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            i += 1;
            continue;
        }
        if in_fence {
            i += 1;
            continue;
        }

        // Look for a Markdown table header + separator row
        if i + 1 < lines.len() {
            if let (Some(header), Some(sep)) =
                (split_md_table_row(lines[i]), split_md_table_row(lines[i + 1]))
            {
                if is_separator_row(&sep) {
                    if let Some(cols) = detect_contract_columns(&header) {
                        i += 2;
                        while i < lines.len() {
                            let row_line = i + 1;
                            let Some(cells) = split_md_table_row(lines[i]) else {
                                break;
                            };
                            if is_separator_row(&cells) {
                                i += 1;
                                continue;
                            }
                            let des = cols
                                .designator
                                .and_then(|c| cells.get(c))
                                .map(|s| s.trim())
                                .unwrap_or("");
                            let pin = cols
                                .pin
                                .and_then(|c| cells.get(c))
                                .map(|s| s.trim())
                                .unwrap_or("");
                            let net = cols
                                .net
                                .and_then(|c| cells.get(c))
                                .map(|s| s.trim())
                                .unwrap_or("");
                            let macro_name = cols
                                .macro_col
                                .and_then(|c| cells.get(c))
                                .map(|s| s.trim())
                                .unwrap_or("");

                            if !des.is_empty() && !pin.is_empty() {
                                check_contract_row(
                                    row_line,
                                    des,
                                    pin,
                                    net,
                                    macro_name,
                                    registry,
                                    has_macros,
                                    &has_macro,
                                    &mut findings,
                                );
                            }
                            i += 1;
                        }
                        continue;
                    }
                }
            }
        }
        i += 1;
    }

    findings
}

#[allow(clippy::too_many_arguments)]
fn check_contract_row<F>(
    line: usize,
    designator: &str,
    pin_spec: &str,
    declared_net: &str,
    macro_name: &str,
    registry: &EdaRegistry,
    has_macros: bool,
    has_macro: &F,
    findings: &mut Vec<HwContractFinding>,
) where
    F: Fn(&str) -> bool,
{
    let Some(hit) = registry.lookup_component(designator, None) else {
        findings.push(HwContractFinding {
            line,
            severity: "warning".to_string(),
            title: format!("软硬件契约：原理图未找到位号 `{designator}`"),
            detail: format!("第 {line} 行声明了 `{designator}` 引脚 `{pin_spec}`，但已加载的原理图/网表中不存在该位号。"),
        });
        return;
    };

    // Match pin by pin number OR pin name (e.g. `67`, `PA8`, or `67 (PA8)`)
    let pin_tokens: Vec<&str> = pin_spec
        .split([' ', '(', ')', '/', ','])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let matched_pin = hit.component.pins.iter().find(|p| {
        pin_tokens.iter().any(|tok| {
            p.pin_number.eq_ignore_ascii_case(tok) || p.pin_name.eq_ignore_ascii_case(tok)
        })
    });

    match matched_pin {
        None => {
            findings.push(HwContractFinding {
                line,
                severity: "warning".to_string(),
                title: format!("软硬件契约：`{designator}` 未找到引脚 `{pin_spec}`"),
                detail: format!(
                    "在 {} 中未找到 `{designator}` 的 `{pin_spec}` 引脚定义。",
                    hit.project_name
                ),
            });
        }
        Some(pin) => {
            if !declared_net.is_empty() && declared_net != "-" && declared_net != "—" {
                match pin.net_name.as_deref() {
                    Some(actual_net) if actual_net.eq_ignore_ascii_case(declared_net) => {}
                    Some(actual_net) => {
                        findings.push(HwContractFinding {
                            line,
                            severity: "error".to_string(),
                            title: format!(
                                "软硬件契约冲突：{designator}.{pin_spec} 实连 {actual_net}（声明 {declared_net}）"
                            ),
                            detail: format!(
                                "文档声明网络 `{declared_net}`，但原理图 ({}) 实际连接到 `{actual_net}`。",
                                hit.project_name
                            ),
                        });
                    }
                    None => {
                        findings.push(HwContractFinding {
                            line,
                            severity: "warning".to_string(),
                            title: format!("软硬件契约：{designator}.{pin_spec} 在原理图中悬空"),
                            detail: format!(
                                "文档声明网络 `{declared_net}`，但 {} 中该引脚未连接网络。",
                                hit.project_name
                            ),
                        });
                    }
                }
            }
        }
    }

    // Optional C macro verification when firmware defines were supplied
    if !macro_name.is_empty()
        && macro_name != "-"
        && macro_name != "—"
        && has_macros
        && macro_name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !has_macro(macro_name)
    {
        findings.push(HwContractFinding {
            line,
            severity: "warning".to_string(),
            title: format!("软硬件契约：固件中未找到宏 `{macro_name}`"),
            detail: format!(
                "引脚分配表将 {designator}.{pin_spec} 关联到 C 宏 `{macro_name}`，但工程头文件中未找到该定义。"
            ),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::eda::enet::parse_enet_json;

    #[test]
    fn flags_schematic_net_mismatch_and_missing_c_macro() {
        let enet = r#"{
  "version": "2.0.0",
  "project": "FOC_Power",
  "components": {
    "U1": {
      "props": { "Designator": "U1", "DeviceName": "STM32F407VGT6" },
      "pins": {
        "67": { "name": "PA8", "net": "PWM_UH" },
        "51": { "name": "PB12", "net": "FOC_BKIN" }
      }
    }
  }
}"#;
        let idx = parse_enet_json(enet, "FOC", "hw/foc.enet", "/abs/foc.enet").unwrap();
        let mut reg = EdaRegistry::default();
        reg.upsert_project(idx, true);

        let mut macros = HashMap::new();
        macros.insert("PWM_UH_PIN".to_string(), "GPIO_PIN_8".to_string());

        let md = r#"
| 位号 | 引脚 | 网络 | 固件宏 |
| --- | --- | --- | --- |
| `U1` | `PA8` | `PWM_UH` | `PWM_UH_PIN` |
| `U1` | `PB12` | `WRONG_NET` | `MISSING_BKIN_MACRO` |
"#;
        let findings = verify_markdown_hw_contracts(md, &reg, &macros);
        assert_eq!(findings.len(), 2);
        assert!(findings.iter().any(|f| f.severity == "error" && f.detail.contains("FOC_BKIN")));
        assert!(findings.iter().any(|f| f.detail.contains("MISSING_BKIN_MACRO")));
    }
}
