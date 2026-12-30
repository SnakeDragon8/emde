//! EasyEDA Pro (`.epro2`, `.epro`) and netlist (`.enet`) defensive lightweight extractor
//! and HW-SW pin contract verifier.

pub mod contract;
pub mod enet;
pub mod epro;
pub mod epro2;

use emde_core::fs::{canonical_normalized, normalize_slashes, relative_posix_path, resolve_within_roots};
use emde_core::workspace::WorkspaceConfig;
use crate::contains_ascii_ci_bytes;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdaSheetSummary {
    pub id: String,
    pub title: String,
    pub doc_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdaPinConnection {
    pub pin_number: String,
    pub pin_name: String,
    pub net_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EdaComponent {
    pub designator: String,
    pub value: String,
    pub device_name: String,
    pub footprint: String,
    pub manufacturer_part: Option<String>,
    pub supplier_part: Option<String>,
    pub sheet_title: Option<String>,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub pins: Vec<EdaPinConnection>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdaNetEndpoint {
    pub designator: String,
    pub pin_number: String,
    pub pin_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdaNet {
    pub name: String,
    pub endpoints: Vec<EdaNetEndpoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EdaProjectIndex {
    pub id: String,
    pub name: String,
    pub format: String, // "epro2" | "epro" | "enet"
    pub rel_path: String,
    pub abs_path: String,
    pub sheets: Vec<EdaSheetSummary>,
    pub components: Vec<EdaComponent>,
    pub nets: Vec<EdaNet>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdaProjectSummary {
    pub id: String,
    pub name: String,
    pub format: String,
    pub rel_path: String,
    pub sheet_count: usize,
    pub component_count: usize,
    pub net_count: usize,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EdaComponentHit {
    pub project_id: String,
    pub project_name: String,
    pub project_rel_path: String,
    pub component: EdaComponent,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdaNetHit {
    pub project_id: String,
    pub project_name: String,
    pub project_rel_path: String,
    pub net: EdaNet,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdaSearchHit {
    /// `"component"` | `"net"`
    pub kind: String,
    pub name: String,
    pub detail: String,
    pub project_id: String,
    pub project_rel_path: String,
    pub sheet_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdaComponentSummary {
    pub designator: String,
    pub value: String,
    pub device_name: String,
    pub footprint: String,
    pub manufacturer_part: Option<String>,
    pub sheet_title: Option<String>,
    pub pin_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdaNetSummary {
    pub name: String,
    pub endpoint_count: usize,
    pub preview_endpoints: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdaProjectOverview {
    pub id: String,
    pub name: String,
    pub format: String,
    pub rel_path: String,
    pub sheets: Vec<EdaSheetSummary>,
    pub components: Vec<EdaComponentSummary>,
    pub nets: Vec<EdaNetSummary>,
    pub projects: Vec<EdaProjectSummary>,
}

#[derive(Debug, Default)]
pub struct EdaRegistry {
    pub epoch: u64,
    pub discovered: Vec<PathBuf>,
    pub discovered_for_epoch: Option<u64>,
    pub projects: Vec<EdaProjectIndex>,
    pub active_project_id: Option<String>,
    by_designator: HashMap<String, Vec<(usize, usize)>>,
    by_net: HashMap<String, Vec<(usize, usize)>>,
}

impl EdaRegistry {
    pub fn clear(&mut self) {
        self.epoch = 0;
        self.discovered.clear();
        self.discovered_for_epoch = None;
        self.projects.clear();
        self.active_project_id = None;
        self.by_designator.clear();
        self.by_net.clear();
    }

    pub fn is_empty(&self) -> bool {
        self.projects.is_empty()
    }

    pub fn is_discovered_for(&self, epoch: u64) -> bool {
        self.discovered_for_epoch == Some(epoch)
    }

    pub fn rebuild_indexes(&mut self) {
        self.by_designator.clear();
        self.by_net.clear();
        for (p_idx, proj) in self.projects.iter().enumerate() {
            for (c_idx, comp) in proj.components.iter().enumerate() {
                self.by_designator
                    .entry(comp.designator.to_ascii_uppercase())
                    .or_default()
                    .push((p_idx, c_idx));
            }
            for (n_idx, net) in proj.nets.iter().enumerate() {
                self.by_net
                    .entry(net.name.to_ascii_uppercase())
                    .or_default()
                    .push((p_idx, n_idx));
            }
        }
    }

    pub fn upsert_project(&mut self, mut project: EdaProjectIndex, make_active: bool) {
        // If an `.enet` netlist shares the same workspace as an `.epro2`/`.epro`, merge missing pin nets
        // while keeping both projects searchable.
        if let Some(pos) = self
            .projects
            .iter()
            .position(|p| p.abs_path.eq_ignore_ascii_case(&project.abs_path))
        {
            self.projects[pos] = project;
            if make_active || self.active_project_id.is_none() {
                self.active_project_id = Some(self.projects[pos].id.clone());
            }
        } else {
            let id = project.id.clone();
            // Enrich newly loaded epro2/epro with any already-loaded enet or vice versa
            if project.format == "enet" {
                for existing in &mut self.projects {
                    if existing.format != "enet" {
                        merge_netlist_into_project(existing, &project);
                    }
                }
            } else {
                for existing in &self.projects {
                    if existing.format == "enet" {
                        merge_netlist_into_project(&mut project, existing);
                    }
                }
            }
            self.projects.push(project);
            if make_active || self.active_project_id.is_none() {
                self.active_project_id = Some(id);
            }
        }
        self.rebuild_indexes();
    }

    pub fn summaries(&self) -> Vec<EdaProjectSummary> {
        self.projects
            .iter()
            .map(|p| EdaProjectSummary {
                id: p.id.clone(),
                name: p.name.clone(),
                format: p.format.clone(),
                rel_path: p.rel_path.clone(),
                sheet_count: p.sheets.len(),
                component_count: p.components.len(),
                net_count: p.nets.len(),
                active: self.active_project_id.as_deref() == Some(p.id.as_str()),
            })
            .collect()
    }

    pub fn project_overview(&self, project_hint: Option<&str>) -> Option<EdaProjectOverview> {
        if self.projects.is_empty() {
            return None;
        }
        let target = if let Some(hint) = project_hint.map(str::trim).filter(|s| !s.is_empty()) {
            let norm = hint.replace('\\', "/").to_ascii_lowercase();
            self.projects
                .iter()
                .find(|p| {
                    p.id.eq_ignore_ascii_case(hint)
                        || p.name.eq_ignore_ascii_case(hint)
                        || p.rel_path.to_ascii_lowercase() == norm
                        || p.rel_path.to_ascii_lowercase().ends_with(&norm)
                })
                .or_else(|| self.projects.iter().find(|p| p.format != "enet"))
                .or_else(|| self.projects.first())
        } else {
            self.active_project_id
                .as_deref()
                .and_then(|aid| self.projects.iter().find(|p| p.id == aid))
                .or_else(|| self.projects.iter().find(|p| p.format != "enet"))
                .or_else(|| self.projects.first())
        }?;

        let components = target
            .components
            .iter()
            .map(|c| EdaComponentSummary {
                designator: c.designator.clone(),
                value: c.value.clone(),
                device_name: c.device_name.clone(),
                footprint: c.footprint.clone(),
                manufacturer_part: c.manufacturer_part.clone(),
                sheet_title: c.sheet_title.clone(),
                pin_count: c.pins.len(),
            })
            .collect();

        let nets = target
            .nets
            .iter()
            .map(|n| EdaNetSummary {
                name: n.name.clone(),
                endpoint_count: n.endpoints.len(),
                preview_endpoints: n
                    .endpoints
                    .iter()
                    .take(4)
                    .map(|e| format!("{}.{}", e.designator, e.pin_number))
                    .collect(),
            })
            .collect();

        Some(EdaProjectOverview {
            id: target.id.clone(),
            name: target.name.clone(),
            format: target.format.clone(),
            rel_path: target.rel_path.clone(),
            sheets: target.sheets.clone(),
            components,
            nets,
            projects: self.summaries(),
        })
    }

    pub fn lookup_component(
        &self,
        designator: &str,
        project_hint: Option<&str>,
    ) -> Option<EdaComponentHit> {
        let key = designator.trim().to_ascii_uppercase();
        let hits = self.by_designator.get(&key)?;
        let &(p_idx, c_idx) = pick_preferred_hit(&self.projects, hits, project_hint, self.active_project_id.as_deref())?;
        let proj = &self.projects[p_idx];
        Some(EdaComponentHit {
            project_id: proj.id.clone(),
            project_name: proj.name.clone(),
            project_rel_path: proj.rel_path.clone(),
            component: proj.components[c_idx].clone(),
        })
    }

    pub fn lookup_net(&self, net_name: &str, project_hint: Option<&str>) -> Option<EdaNetHit> {
        let key = net_name.trim().to_ascii_uppercase();
        let hits = self.by_net.get(&key)?;
        let &(p_idx, n_idx) = pick_preferred_hit(&self.projects, hits, project_hint, self.active_project_id.as_deref())?;
        let proj = &self.projects[p_idx];
        Some(EdaNetHit {
            project_id: proj.id.clone(),
            project_name: proj.name.clone(),
            project_rel_path: proj.rel_path.clone(),
            net: proj.nets[n_idx].clone(),
        })
    }

    pub fn search_symbols(&self, query: &str, limit: usize) -> Vec<EdaSearchHit> {
        let q = query.trim().to_ascii_lowercase();
        let qb = q.as_bytes();
        let max_items = limit.clamp(1, 200);
        let mut results = Vec::new();
        let mut seen = BTreeSet::new();

        for proj in &self.projects {
            for comp in &proj.components {
                if !qb.is_empty() {
                    let matched = contains_ascii_ci_bytes(comp.designator.as_bytes(), qb)
                        || contains_ascii_ci_bytes(comp.value.as_bytes(), qb)
                        || contains_ascii_ci_bytes(comp.device_name.as_bytes(), qb)
                        || contains_ascii_ci_bytes(comp.footprint.as_bytes(), qb)
                        || comp
                            .manufacturer_part
                            .as_deref()
                            .is_some_and(|m| contains_ascii_ci_bytes(m.as_bytes(), qb));
                    if !matched {
                        continue;
                    }
                }
                let dedup = format!("c:{}:{}", proj.id, comp.designator.to_ascii_uppercase());
                if !seen.insert(dedup) {
                    continue;
                }
                let part = comp
                    .manufacturer_part
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .or(if !comp.value.is_empty() { Some(comp.value.as_str()) } else { None })
                    .unwrap_or(&comp.device_name);
                let detail = if part.is_empty() {
                    proj.name.clone()
                } else {
                    format!("{part} · {}", proj.name)
                };
                results.push(EdaSearchHit {
                    kind: "component".to_string(),
                    name: comp.designator.clone(),
                    detail,
                    project_id: proj.id.clone(),
                    project_rel_path: proj.rel_path.clone(),
                    sheet_title: comp.sheet_title.clone(),
                });
                if results.len() >= max_items {
                    return results;
                }
            }

            for net in &proj.nets {
                if !qb.is_empty() && !contains_ascii_ci_bytes(net.name.as_bytes(), qb) {
                    continue;
                }
                let dedup = format!("n:{}:{}", proj.id, net.name.to_ascii_uppercase());
                if !seen.insert(dedup) {
                    continue;
                }
                let preview: Vec<String> = net
                    .endpoints
                    .iter()
                    .take(4)
                    .map(|e| format!("{}.{}", e.designator, e.pin_number))
                    .collect();
                let detail = if preview.is_empty() {
                    format!("网络 · {}", proj.name)
                } else {
                    format!("{} ({} 端点) · {}", preview.join(", "), net.endpoints.len(), proj.name)
                };
                results.push(EdaSearchHit {
                    kind: "net".to_string(),
                    name: net.name.clone(),
                    detail,
                    project_id: proj.id.clone(),
                    project_rel_path: proj.rel_path.clone(),
                    sheet_title: None,
                });
                if results.len() >= max_items {
                    return results;
                }
            }
        }

        results
    }
}

fn pick_preferred_hit<'a>(
    projects: &[EdaProjectIndex],
    hits: &'a [(usize, usize)],
    project_hint: Option<&str>,
    active_id: Option<&str>,
) -> Option<&'a (usize, usize)> {
    if let Some(hint) = project_hint.map(str::trim).filter(|s| !s.is_empty()) {
        let lower = hint.to_ascii_lowercase();
        if let Some(found) = hits.iter().find(|&&(p_idx, _)| {
            let p = &projects[p_idx];
            p.id.eq_ignore_ascii_case(hint)
                || p.name.eq_ignore_ascii_case(hint)
                || p.rel_path.to_ascii_lowercase().ends_with(&lower)
        }) {
            return Some(found);
        }
    }
    if let Some(aid) = active_id {
        if let Some(found) = hits.iter().find(|&&(p_idx, _)| projects[p_idx].id == aid) {
            return Some(found);
        }
    }
    // Prefer epro2/epro over enet when both have the same component
    hits.iter()
        .find(|&&(p_idx, _)| projects[p_idx].format != "enet")
        .or_else(|| hits.first())
}

/// Merge `.enet` pin-to-net connections into an `.epro2`/`.epro` index when schematic wire tracing
/// lacked a net name for a pin or a component.
fn merge_netlist_into_project(target: &mut EdaProjectIndex, netlist: &EdaProjectIndex) {
    let net_comp_map: HashMap<String, &EdaComponent> = netlist
        .components
        .iter()
        .map(|c| (c.designator.to_ascii_uppercase(), c))
        .collect();

    for comp in &mut target.components {
        let Some(nl_comp) = net_comp_map.get(&comp.designator.to_ascii_uppercase()) else {
            continue;
        };
        if comp.value.is_empty() && !nl_comp.value.is_empty() {
            comp.value = nl_comp.value.clone();
        }
        if comp.device_name.is_empty() && !nl_comp.device_name.is_empty() {
            comp.device_name = nl_comp.device_name.clone();
        }
        if comp.footprint.is_empty() && !nl_comp.footprint.is_empty() {
            comp.footprint = nl_comp.footprint.clone();
        }
        let mut pin_by_num: HashMap<String, usize> = comp
            .pins
            .iter()
            .enumerate()
            .map(|(i, p)| (p.pin_number.to_ascii_uppercase(), i))
            .collect();
        for nl_pin in &nl_comp.pins {
            let key = nl_pin.pin_number.to_ascii_uppercase();
            if let Some(&idx) = pin_by_num.get(&key) {
                if comp.pins[idx].net_name.is_none() && nl_pin.net_name.is_some() {
                    comp.pins[idx].net_name = nl_pin.net_name.clone();
                }
                if comp.pins[idx].pin_name.is_empty() && !nl_pin.pin_name.is_empty() {
                    comp.pins[idx].pin_name = nl_pin.pin_name.clone();
                }
            } else {
                pin_by_num.insert(key, comp.pins.len());
                comp.pins.push(nl_pin.clone());
            }
        }
    }

    // Recompute unified nets list from merged components + any extra netlist nets
    let mut net_map: BTreeMap<String, Vec<EdaNetEndpoint>> = BTreeMap::new();
    for comp in &target.components {
        for pin in &comp.pins {
            if let Some(ref net) = pin.net_name {
                let n = net.trim();
                if !n.is_empty() {
                    net_map.entry(n.to_string()).or_default().push(EdaNetEndpoint {
                        designator: comp.designator.clone(),
                        pin_number: pin.pin_number.clone(),
                        pin_name: pin.pin_name.clone(),
                    });
                }
            }
        }
    }
    for nl_net in &netlist.nets {
        net_map
            .entry(nl_net.name.clone())
            .or_insert_with(|| nl_net.endpoints.clone());
    }
    target.nets = net_map
        .into_iter()
        .map(|(name, endpoints)| EdaNet { name, endpoints })
        .collect();
}

/// Build unified `nets` list from extracted components' pin connections.
pub(crate) fn build_nets_from_components(components: &[EdaComponent]) -> Vec<EdaNet> {
    let mut map: BTreeMap<String, Vec<EdaNetEndpoint>> = BTreeMap::new();
    for comp in components {
        for pin in &comp.pins {
            if let Some(ref net) = pin.net_name {
                let trimmed = net.trim();
                if !trimmed.is_empty() {
                    map.entry(trimmed.to_string())
                        .or_default()
                        .push(EdaNetEndpoint {
                            designator: comp.designator.clone(),
                            pin_number: pin.pin_number.clone(),
                            pin_name: pin.pin_name.clone(),
                        });
                }
            }
        }
    }
    map.into_iter()
        .map(|(name, endpoints)| EdaNet { name, endpoints })
        .collect()
}

pub fn load_eda_file(path: &Path, ws_root: Option<&Path>) -> Result<EdaProjectIndex, String> {
    if !path.is_file() {
        return Err(format!("EDA 文件不存在：{}", path.display()));
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let rel_path = match ws_root {
        Some(ws) => relative_posix_path(ws, path),
        None => normalize_slashes(path),
    };
    let abs_path = normalize_slashes(&canonical_normalized(path));

    match ext.as_str() {
        "epro2" => epro2::parse_epro2_file(path, &rel_path, &abs_path),
        "epro" => epro::parse_epro_file(path, &rel_path, &abs_path),
        "enet" => enet::parse_enet_file(path, &rel_path, &abs_path),
        _ => Err(format!("不支持的 EDA 文件格式：.{ext}（支持 .epro2 / .epro / .enet）")),
    }
}

/// Discover `.epro2`, `.epro`, and `.enet` files inside authorized workspace/project roots.
pub fn discover_eda_files(
    ws_root: Option<&Path>,
    project_root: Option<&Path>,
    config: &WorkspaceConfig,
    allowed_roots: &[PathBuf],
) -> Vec<PathBuf> {
    let root_refs: Vec<&Path> = allowed_roots.iter().map(PathBuf::as_path).collect();
    let mut found: Vec<PathBuf> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();

    let mut push_if_valid = |cand: PathBuf| {
        if let Some(resolved) = resolve_within_roots(&root_refs, &cand) {
            if resolved.is_file() {
                let key = normalize_slashes(&resolved).to_ascii_lowercase();
                if seen.insert(key) {
                    found.push(resolved);
                }
            }
        }
    };

    if let Some(hw) = config.hardware.as_ref() {
        for raw in hw.eda_projects.iter().chain(hw.netlists.iter()) {
            let p = Path::new(raw);
            if p.is_absolute() {
                push_if_valid(p.to_path_buf());
            } else {
                if let Some(ws) = ws_root {
                    push_if_valid(ws.join(p));
                }
                if let Some(proj) = project_root {
                    push_if_valid(proj.join(p));
                }
            }
        }
    }

    // Shallow recursive scan (max depth 5) within workspace and project roots
    for base in [ws_root, project_root].into_iter().flatten() {
        scan_eda_dir(base, 0, 5, &mut push_if_valid);
    }

    // Order `.epro2` -> `.epro` -> `.enet` deterministically
    found.sort_by(|a, b| {
        let rank = |p: &Path| match p
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref()
        {
            Some("epro2") => 0u8,
            Some("epro") => 1u8,
            Some("enet") => 2u8,
            _ => 3u8,
        };
        rank(a).cmp(&rank(b)).then_with(|| a.cmp(b))
    });
    found
}

fn scan_eda_dir<F>(dir: &Path, depth: usize, max_depth: usize, push: &mut F)
where
    F: FnMut(PathBuf),
{
    if depth > max_depth {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if path.is_dir() {
            if matches!(
                name_str.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | "build" | ".emde"
            ) {
                continue;
            }
            scan_eda_dir(&path, depth + 1, max_depth, push);
        } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            let lower = ext.to_ascii_lowercase();
            if matches!(lower.as_str(), "epro2" | "epro" | "enet") {
                push(path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::eda::enet::parse_enet_json;

    #[test]
    fn registry_searches_components_and_nets_case_insensitively_and_builds_overview() {
        let raw = r#"{
  "version": "2.0.0",
  "project": "FOC_Power",
  "components": {
    "U1": {
      "props": { "Designator": "U1", "DeviceName": "STM32F407VGT6", "Footprint": "LQFP-100" },
      "pins": { "67": { "name": "PA8", "net": "PWM_UH" } }
    },
    "U2": {
      "props": { "Designator": "U2", "Manufacturer Part": "DRV8301DCAR", "Footprint": "HTSSOP-56" },
      "pins": { "12": { "name": "INH_A", "net": "PWM_UH" } }
    }
  }
}"#;
        let idx = parse_enet_json(raw, "FOC_Power", "hardware/foc.enet", "/abs/foc.enet").unwrap();
        let mut reg = EdaRegistry::default();
        reg.upsert_project(idx, true);

        let comp_hits = reg.search_symbols("drv8301", 10);
        assert_eq!(comp_hits.len(), 1);
        assert_eq!(comp_hits[0].kind, "component");
        assert_eq!(comp_hits[0].name, "U2");

        let net_hits = reg.search_symbols("pwm_uh", 10);
        assert_eq!(net_hits.len(), 1);
        assert_eq!(net_hits[0].kind, "net");
        assert_eq!(net_hits[0].name, "PWM_UH");

        let overview = reg.project_overview(None).expect("overview available");
        assert_eq!(overview.components.len(), 2);
        assert_eq!(overview.nets.len(), 1);
        assert_eq!(overview.nets[0].endpoint_count, 2);
    }
}
