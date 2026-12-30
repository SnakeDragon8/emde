//! Defensive lightweight parser for EasyEDA Pro v2 (`.epro2`) ZIP containers.
//!
//! Archive layout:
//! - `project2.json`: project metadata (`title`, `editorVersion`)
//! - `*.epru`: concatenated multi-document record stream, each line `{outerJson}||{innerJson}|`
//!   delimited by `DOCHEAD` records (`SCH_PAGE`, `PCB`, `SYMBOL`, `DEVICE`, `FOOTPRINT`).

use crate::eda::{
    build_nets_from_components, EdaComponent, EdaPinConnection, EdaProjectIndex, EdaSheetSummary,
};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::Read;
use std::path::Path;
use zip::ZipArchive;

#[derive(Debug, Default)]
struct RawSegment {
    uuid: String,
    doc_type: String,
    meta: HashMap<String, Value>,
    deleted: bool,
    recs: Vec<RawRecord>,
}

#[derive(Debug)]
struct RawRecord {
    rec_type: String,
    id: String,
    data: Value,
}

#[derive(Debug, Clone)]
struct SymbolPinDef {
    pin_number: String,
    pin_name: String,
    x: f64,
    y: f64,
}

#[derive(Debug, Default)]
struct SymbolDef {
    defaults: HashMap<String, String>,
    pins: Vec<SymbolPinDef>,
}

#[derive(Debug, Clone)]
struct WireSeg {
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    net: String,
}

enum EpruLineParse {
    Parsed {
        rec_type: String,
        id: String,
        inner: Value,
    },
    Skipped,
    Malformed,
}

#[inline]
fn is_relevant_epru_rec_type(rec_type: &str) -> bool {
    matches!(
        rec_type,
        "DOCHEAD" | "META" | "DELETE_DOC" | "ATTR" | "PIN" | "LINE" | "PAD" | "COMPONENT"
    )
}

/// Fast-path `.epru` line parser: inspects `outer.type` first and skips deserializing the
/// `inner` JSON tree completely for graphical records (`TRACK`, `POLY`, `VIA`, `COPPERAREA`, etc.).
fn parse_epru_line_fast(line: &str) -> EpruLineParse {
    let Some(idx) = line.find("||") else {
        return EpruLineParse::Malformed;
    };
    let Ok(outer) = serde_json::from_str::<Value>(&line[..idx]) else {
        return EpruLineParse::Malformed;
    };
    let rec_type = outer.get("type").and_then(Value::as_str).unwrap_or("");
    if !is_relevant_epru_rec_type(rec_type) {
        return EpruLineParse::Skipped;
    }
    let mut tail = &line[idx + 2..];
    if let Some(stripped) = tail.strip_suffix('|') {
        tail = stripped;
    }
    let Ok(inner) = serde_json::from_str::<Value>(tail) else {
        return EpruLineParse::Malformed;
    };
    let id = outer.get("id").and_then(value_as_string).unwrap_or_default();
    EpruLineParse::Parsed {
        rec_type: rec_type.to_string(),
        id,
        inner,
    }
}

const WIRE_GRID_CELL: f64 = 20.0;
const WIRE_MATCH_TOL: f64 = 1.5;

struct WireSpatialIndex<'a> {
    segs: &'a [WireSeg],
    grid: HashMap<(i32, i32), Vec<usize>>,
    overflow: Vec<usize>,
}

impl<'a> WireSpatialIndex<'a> {
    fn build(segs: &'a [WireSeg]) -> Self {
        let mut grid: HashMap<(i32, i32), Vec<usize>> = HashMap::with_capacity(segs.len());
        let mut overflow = Vec::new();
        for (idx, w) in segs.iter().enumerate() {
            let min_x = w.x1.min(w.x2) - WIRE_MATCH_TOL;
            let max_x = w.x1.max(w.x2) + WIRE_MATCH_TOL;
            let min_y = w.y1.min(w.y2) - WIRE_MATCH_TOL;
            let max_y = w.y1.max(w.y2) + WIRE_MATCH_TOL;
            let cx0 = (min_x / WIRE_GRID_CELL).floor() as i32;
            let cx1 = (max_x / WIRE_GRID_CELL).floor() as i32;
            let cy0 = (min_y / WIRE_GRID_CELL).floor() as i32;
            let cy1 = (max_y / WIRE_GRID_CELL).floor() as i32;
            let cell_span = (cx1 as i64 - cx0 as i64 + 1) * (cy1 as i64 - cy0 as i64 + 1);
            if cell_span > 256 || cell_span <= 0 {
                overflow.push(idx);
                continue;
            }
            for cx in cx0..=cx1 {
                for cy in cy0..=cy1 {
                    grid.entry((cx, cy)).or_default().push(idx);
                }
            }
        }
        Self {
            segs,
            grid,
            overflow,
        }
    }

    fn find_net_at(&self, wx: f64, wy: f64) -> Option<String> {
        let cx = (wx / WIRE_GRID_CELL).floor() as i32;
        let cy = (wy / WIRE_GRID_CELL).floor() as i32;
        if let Some(bucket) = self.grid.get(&(cx, cy)) {
            for &idx in bucket {
                let w = &self.segs[idx];
                if point_on_segment(wx, wy, w, WIRE_MATCH_TOL) {
                    return Some(w.net.clone());
                }
            }
        }
        for &idx in &self.overflow {
            let w = &self.segs[idx];
            if point_on_segment(wx, wy, w, WIRE_MATCH_TOL) {
                return Some(w.net.clone());
            }
        }
        None
    }
}

fn value_as_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn resolve_attr_placeholders(attrs: &HashMap<String, String>, raw: &str) -> String {
    if !raw.contains('{') {
        return raw.to_string();
    }
    let mut out = raw.strip_prefix('=').unwrap_or(raw).to_string();
    for _ in 0..3 {
        let mut changed = false;
        let mut next = String::with_capacity(out.len());
        let bytes = out.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            if bytes[i] == b'=' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
                if let Some(end) = out[i + 2..].find('}') {
                    let key = &out[i + 2..i + 2 + end];
                    if let Some(val) = attrs.get(key) {
                        next.push_str(val);
                    }
                    i += 3 + end;
                    changed = true;
                    continue;
                }
            }
            if bytes[i] == b'{' {
                if let Some(end) = out[i + 1..].find('}') {
                    let key = &out[i + 1..i + 1 + end];
                    if let Some(val) = attrs.get(key) {
                        next.push_str(val);
                    }
                    i += 2 + end;
                    changed = true;
                    continue;
                }
            }
            let ch = out[i..].chars().next().unwrap();
            next.push(ch);
            i += ch.len_utf8();
        }
        out = next;
        if !changed {
            break;
        }
    }
    out
}

fn transform_pin(px: f64, py: f64, cx: f64, cy: f64, rot_deg: f64, mirror: bool) -> (f64, f64) {
    let mx = if mirror { -px } else { px };
    let rad = rot_deg.to_radians();
    let (s, c) = rad.sin_cos();
    let rx = mx * c - py * s;
    let ry = mx * s + py * c;
    (cx + rx, cy + ry)
}

fn point_on_segment(px: f64, py: f64, seg: &WireSeg, tol: f64) -> bool {
    let min_x = seg.x1.min(seg.x2) - tol;
    let max_x = seg.x1.max(seg.x2) + tol;
    let min_y = seg.y1.min(seg.y2) - tol;
    let max_y = seg.y1.max(seg.y2) + tol;
    if px < min_x || px > max_x || py < min_y || py > max_y {
        return false;
    }
    let dx = seg.x2 - seg.x1;
    let dy = seg.y2 - seg.y1;
    let len_sq = dx * dx + dy * dy;
    if len_sq < 1e-6 {
        return (px - seg.x1).hypot(py - seg.y1) <= tol;
    }
    let t = (((px - seg.x1) * dx + (py - seg.y1) * dy) / len_sq).clamp(0.0, 1.0);
    let proj_x = seg.x1 + t * dx;
    let proj_y = seg.y1 + t * dy;
    (px - proj_x).hypot(py - proj_y) <= tol
}

pub fn parse_epro2_file(
    path: &Path,
    rel_path: &str,
    abs_path: &str,
) -> Result<EdaProjectIndex, String> {
    let file = File::open(path).map_err(|e| format!("打开 .epro2 文件失败：{e}"))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("解析 .epro2 ZIP 容器失败：{e}"))?;

    let mut project_name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Project")
        .to_string();
    let mut epru_text: Option<String> = None;
    let mut warnings: Vec<String> = Vec::new();

    for i in 0..archive.len() {
        let Ok(mut entry) = archive.by_index(i) else {
            continue;
        };
        let name = entry.name().to_string();
        let lower = name.to_ascii_lowercase();
        if lower == "project2.json" || lower.ends_with("/project2.json") {
            let mut s = String::new();
            if entry.read_to_string(&mut s).is_ok() {
                if let Ok(v) = serde_json::from_str::<Value>(&s) {
                    if let Some(title) = v.get("title").and_then(Value::as_str) {
                        if !title.trim().is_empty() {
                            project_name = title.trim().to_string();
                        }
                    }
                }
            }
        } else if lower.ends_with(".epru") {
            let mut s = String::new();
            if entry.read_to_string(&mut s).is_ok() {
                epru_text = Some(s);
            }
        }
    }

    let Some(epru) = epru_text else {
        return Err("未在 .epro2 压缩包中找到 .epru 工程记录流".to_string());
    };

    parse_epru_stream(&epru, &project_name, rel_path, abs_path, &mut warnings)
}

pub fn parse_epru_stream(
    epru: &str,
    project_name: &str,
    rel_path: &str,
    abs_path: &str,
    warnings: &mut Vec<String>,
) -> Result<EdaProjectIndex, String> {
    let mut segments: Vec<RawSegment> = Vec::new();
    let mut bad_lines = 0usize;

    for raw_line in epru.lines() {
        let trimmed = raw_line.trim().trim_start_matches('\u{feff}');
        if trimmed.is_empty() {
            continue;
        }
        let (rec_type, id, inner) = match parse_epru_line_fast(trimmed) {
            EpruLineParse::Parsed {
                rec_type,
                id,
                inner,
            } => (rec_type, id, inner),
            EpruLineParse::Skipped => continue,
            EpruLineParse::Malformed => {
                bad_lines += 1;
                continue;
            }
        };

        if rec_type == "DOCHEAD" {
            let uuid = inner
                .get("uuid")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let doc_type = inner
                .get("docType")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Some(cur) = segments.last_mut() {
                if !uuid.is_empty()
                    && cur.uuid == uuid
                    && cur.recs.iter().all(|r| r.rec_type == "META")
                {
                    if !doc_type.is_empty() {
                        cur.doc_type = doc_type;
                    }
                    continue;
                }
            }
            segments.push(RawSegment {
                uuid,
                doc_type,
                meta: HashMap::new(),
                deleted: false,
                recs: Vec::new(),
            });
            continue;
        }

        if segments.is_empty() {
            segments.push(RawSegment::default());
        }
        let cur = segments.last_mut().unwrap();
        if rec_type == "META" {
            if let Some(obj) = inner.as_object() {
                for (k, v) in obj {
                    cur.meta.insert(k.clone(), v.clone());
                }
            }
        } else if rec_type == "DELETE_DOC"
            && inner.get("isDelete").and_then(Value::as_bool) == Some(true)
        {
            cur.deleted = true;
        }
        cur.recs.push(RawRecord {
            rec_type,
            id,
            data: inner,
        });
    }

    if bad_lines > 0 {
        warnings.push(format!("已跳过 {bad_lines} 行非标准 .epru 记录"));
    }

    // Index SYMBOL & DEVICE library segments first
    let mut symbol_defs: HashMap<String, SymbolDef> = HashMap::new();
    let mut device_defaults: HashMap<String, HashMap<String, String>> = HashMap::new();

    for seg in segments.iter().filter(|s| !s.deleted) {
        if seg.doc_type == "DEVICE" {
            let mut defs = HashMap::new();
            if let Some(Value::Object(map)) = seg.meta.get("attributes") {
                for (k, v) in map {
                    if let Some(sv) = value_as_string(v) {
                        if !sv.is_empty() {
                            defs.insert(k.clone(), sv);
                        }
                    }
                }
            }
            if !seg.uuid.is_empty() {
                device_defaults.insert(seg.uuid.clone(), defs);
            }
        } else if seg.doc_type == "SYMBOL" {
            let mut sdef = SymbolDef::default();
            if let Some(Value::Object(map)) = seg.meta.get("attributes") {
                for (k, v) in map {
                    if let Some(sv) = value_as_string(v) {
                        if !sv.is_empty() {
                            sdef.defaults.insert(k.clone(), sv);
                        }
                    }
                }
            }
            let mut pin_attrs: HashMap<String, HashMap<String, String>> = HashMap::new();
            for r in &seg.recs {
                if r.rec_type != "ATTR" {
                    continue;
                }
                let parent = r.data.get("parentId").and_then(Value::as_str).unwrap_or("");
                let key = r.data.get("key").and_then(Value::as_str).unwrap_or("");
                let val = r.data.get("value").and_then(value_as_string).unwrap_or_default();
                if key.is_empty() || val.is_empty() {
                    continue;
                }
                if parent.is_empty() {
                    sdef.defaults.entry(key.to_string()).or_insert(val);
                } else {
                    pin_attrs
                        .entry(parent.to_string())
                        .or_default()
                        .insert(key.to_string(), val);
                }
            }
            for r in &seg.recs {
                if r.rec_type != "PIN" {
                    continue;
                }
                let x = r.data.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                let y = r.data.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                let attrs = pin_attrs.get(&r.id);
                let pin_number = attrs
                    .and_then(|m| m.get("Pin Number").or_else(|| m.get("NUMBER")))
                    .cloned()
                    .unwrap_or_else(|| (sdef.pins.len() + 1).to_string());
                let pin_name = attrs
                    .and_then(|m| m.get("Pin Name").or_else(|| m.get("NAME")))
                    .cloned()
                    .unwrap_or_else(|| pin_number.clone());
                sdef.pins.push(SymbolPinDef {
                    pin_number,
                    pin_name,
                    x,
                    y,
                });
            }
            if !seg.uuid.is_empty() {
                symbol_defs.insert(seg.uuid.clone(), sdef);
            }
        }
    }

    // Collect renderable sheets & extract components + wire nets
    let mut sheets: Vec<EdaSheetSummary> = Vec::new();
    let mut comp_map: BTreeMap<String, EdaComponent> = BTreeMap::new();

    for seg in segments.iter().filter(|s| !s.deleted) {
        if !matches!(seg.doc_type.as_str(), "SCH_PAGE" | "SCH" | "PCB" | "PANEL") {
            continue;
        }
        let title = seg
            .meta
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("{} {}", seg.doc_type, &seg.uuid[..seg.uuid.len().min(8)]));
        sheets.push(EdaSheetSummary {
            id: seg.uuid.clone(),
            title: title.clone(),
            doc_type: seg.doc_type.clone(),
        });

        // Build parentId -> ATTR map for this segment
        let mut attrs_by_parent: HashMap<String, HashMap<String, String>> = HashMap::new();
        for r in &seg.recs {
            if r.rec_type != "ATTR" {
                continue;
            }
            let Some(parent) = r.data.get("parentId").and_then(Value::as_str) else {
                continue;
            };
            if parent.is_empty() {
                continue;
            }
            let Some(key) = r.data.get("key").and_then(Value::as_str) else {
                continue;
            };
            if let Some(val) = r.data.get("value").and_then(value_as_string) {
                attrs_by_parent
                    .entry(parent.to_string())
                    .or_default()
                    .insert(key.to_string(), val);
            }
        }

        // Collect schematic wires with attached `NET` labels
        let mut wire_segs: Vec<WireSeg> = Vec::new();
        if seg.doc_type == "SCH_PAGE" || seg.doc_type == "SCH" {
            for r in &seg.recs {
                if r.rec_type != "LINE" {
                    continue;
                }
                let Some(group) = r.data.get("lineGroup").and_then(Value::as_str) else {
                    continue;
                };
                let net_name = attrs_by_parent
                    .get(group)
                    .and_then(|m| m.get("NET").or_else(|| m.get("Net")))
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let Some(net) = net_name else {
                    continue;
                };
                let x1 = r.data.get("startX").and_then(Value::as_f64).unwrap_or(0.0);
                let y1 = r.data.get("startY").and_then(Value::as_f64).unwrap_or(0.0);
                let x2 = r.data.get("endX").and_then(Value::as_f64).unwrap_or(0.0);
                let y2 = r.data.get("endY").and_then(Value::as_f64).unwrap_or(0.0);
                wire_segs.push(WireSeg { x1, y1, x2, y2, net });
            }
        }
        let wire_index = WireSpatialIndex::build(&wire_segs);

        // Collect PCB PADs grouped by parent component id (if present)
        let mut pcb_pads_by_parent: HashMap<String, Vec<(String, String)>> = HashMap::new();
        if seg.doc_type == "PCB" {
            for r in &seg.recs {
                if r.rec_type != "PAD" {
                    continue;
                }
                let parent = r
                    .data
                    .get("parentId")
                    .or_else(|| r.data.get("componentId"))
                    .and_then(value_as_string)
                    .unwrap_or_default();
                let num = r.data.get("num").and_then(value_as_string).unwrap_or_default();
                let net = r
                    .data
                    .get("netName")
                    .or_else(|| r.data.get("net"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if !parent.is_empty() && !num.is_empty() && !net.is_empty() {
                    pcb_pads_by_parent.entry(parent).or_default().push((num, net));
                }
            }
        }

        // Extract COMPONENT records
        for r in &seg.recs {
            if r.rec_type != "COMPONENT" {
                continue;
            }
            let mut merged_attrs: HashMap<String, String> = HashMap::new();
            if let Some(Value::Object(inline)) = r.data.get("attrs") {
                for (k, v) in inline {
                    if let Some(sv) = value_as_string(v) {
                        merged_attrs.insert(k.clone(), sv);
                    }
                }
            }
            if let Some(inst_attrs) = attrs_by_parent.get(&r.id) {
                for (k, v) in inst_attrs {
                    if !v.is_empty() || !merged_attrs.contains_key(k) {
                        merged_attrs.insert(k.clone(), v.clone());
                    }
                }
            }

            let sym_uuid = merged_attrs.get("Symbol").cloned().unwrap_or_default();
            let dev_uuid = merged_attrs.get("Device").cloned().unwrap_or_default();
            if let Some(dev_defs) = device_defaults.get(&dev_uuid) {
                for (k, v) in dev_defs {
                    merged_attrs.entry(k.clone()).or_insert_with(|| v.clone());
                }
            }
            if let Some(sym_def) = symbol_defs.get(&sym_uuid) {
                for (k, v) in &sym_def.defaults {
                    merged_attrs.entry(k.clone()).or_insert_with(|| v.clone());
                }
            }

            let designator = merged_attrs
                .get("Designator")
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            // Skip title blocks, power flags without real designators, or unannotated `R?`
            if designator.is_empty()
                || designator.ends_with('?')
                || designator.starts_with('@')
                || designator.eq_ignore_ascii_case("GND")
            {
                continue;
            }

            let mfg_part = merged_attrs
                .get("Manufacturer Part")
                .map(|v| resolve_attr_placeholders(&merged_attrs, v))
                .filter(|s| !s.is_empty());
            let supplier_part = merged_attrs
                .get("Supplier Part")
                .map(|v| resolve_attr_placeholders(&merged_attrs, v))
                .filter(|s| !s.is_empty());
            let footprint = merged_attrs
                .get("Footprint")
                .map(|v| resolve_attr_placeholders(&merged_attrs, v))
                .unwrap_or_default();
            let raw_val = merged_attrs
                .get("Value")
                .or_else(|| merged_attrs.get("Name"))
                .map(|v| resolve_attr_placeholders(&merged_attrs, v))
                .unwrap_or_default();
            let device_name = mfg_part
                .clone()
                .or_else(|| {
                    merged_attrs
                        .get("Name")
                        .map(|v| resolve_attr_placeholders(&merged_attrs, v))
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_else(|| raw_val.clone());

            let cx = r.data.get("x").and_then(Value::as_f64);
            let cy = r.data.get("y").and_then(Value::as_f64);
            let rot = r.data.get("rotation").and_then(Value::as_f64).unwrap_or(0.0);
            let mirror = r.data.get("isMirror").and_then(Value::as_bool).unwrap_or(false);

            let mut pins: Vec<EdaPinConnection> = Vec::new();
            if let Some(sym_def) = symbol_defs.get(&sym_uuid) {
                for sp in &sym_def.pins {
                    let net_name = if let (Some(x), Some(y)) = (cx, cy) {
                        let (wx, wy) = transform_pin(sp.x, sp.y, x, y, rot, mirror);
                        wire_index.find_net_at(wx, wy)
                    } else {
                        None
                    };
                    pins.push(EdaPinConnection {
                        pin_number: sp.pin_number.clone(),
                        pin_name: sp.pin_name.clone(),
                        net_name,
                    });
                }
            }
            if let Some(pcb_pads) = pcb_pads_by_parent.get(&r.id) {
                for (num, net) in pcb_pads {
                    if let Some(existing) = pins
                        .iter_mut()
                        .find(|p| p.pin_number.eq_ignore_ascii_case(num))
                    {
                        if existing.net_name.is_none() {
                            existing.net_name = Some(net.clone());
                        }
                    } else {
                        pins.push(EdaPinConnection {
                            pin_number: num.clone(),
                            pin_name: num.clone(),
                            net_name: Some(net.clone()),
                        });
                    }
                }
            }

            let key = designator.to_ascii_uppercase();
            if let Some(existing) = comp_map.get_mut(&key) {
                if existing.value.is_empty() && !raw_val.is_empty() {
                    existing.value = raw_val;
                }
                if existing.footprint.is_empty() && !footprint.is_empty() {
                    existing.footprint = footprint;
                }
                if existing.manufacturer_part.is_none() {
                    existing.manufacturer_part = mfg_part;
                }
                for p in pins {
                    if let Some(ep) = existing
                        .pins
                        .iter_mut()
                        .find(|x| x.pin_number.eq_ignore_ascii_case(&p.pin_number))
                    {
                        if ep.net_name.is_none() && p.net_name.is_some() {
                            ep.net_name = p.net_name;
                        }
                    } else {
                        existing.pins.push(p);
                    }
                }
            } else {
                comp_map.insert(
                    key,
                    EdaComponent {
                        designator,
                        value: raw_val,
                        device_name,
                        footprint,
                        manufacturer_part: mfg_part,
                        supplier_part,
                        sheet_title: Some(title.clone()),
                        x: cx,
                        y: cy,
                        pins,
                    },
                );
            }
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
        name: project_name.to_string(),
        format: "epro2".to_string(),
        rel_path: rel_path.to_string(),
        abs_path: abs_path.to_string(),
        sheets,
        components,
        nets,
        warnings: std::mem::take(warnings),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_minimal_epru_components_pins_and_wire_nets() {
        let epru = r#"
{"type":"DOCHEAD","ticket":1}||{"docType":"SYMBOL","uuid":"sym-mcu"}|
{"type":"ATTR","ticket":2,"id":"a1"}||{"parentId":"","key":"Manufacturer Part","value":"STM32F407VGT6"}|
{"type":"ATTR","ticket":3,"id":"a2"}||{"parentId":"","key":"Footprint","value":"LQFP-100"}|
{"type":"PIN","ticket":4,"id":"p1"}||{"x":50,"y":0,"length":10,"rotation":180}|
{"type":"ATTR","ticket":5,"id":"pa1"}||{"parentId":"p1","key":"Pin Number","value":"67"}|
{"type":"ATTR","ticket":6,"id":"pa2"}||{"parentId":"p1","key":"Pin Name","value":"PA8"}|
{"type":"DOCHEAD","ticket":10}||{"docType":"SCH_PAGE","uuid":"sch-1"}|
{"type":"META","ticket":11,"id":"META"}||{"title":"SCH_Power"}|
{"type":"COMPONENT","ticket":12,"id":"c1"}||{"x":100,"y":100,"rotation":0,"isMirror":false,"attrs":{}}|
{"type":"ATTR","ticket":13,"id":"ca1"}||{"parentId":"c1","key":"Symbol","value":"sym-mcu"}|
{"type":"ATTR","ticket":14,"id":"ca2"}||{"parentId":"c1","key":"Designator","value":"U1"}|
{"type":"ATTR","ticket":15,"id":"ca3"}||{"parentId":"c1","key":"Name","value":"={Manufacturer Part}"}|
{"type":"WIRE","ticket":16,"id":"w1"}||{}|
{"type":"LINE","ticket":17,"id":"l1"}||{"lineGroup":"w1","startX":150,"startY":100,"endX":220,"endY":100}|
{"type":"ATTR","ticket":18,"id":"wa1"}||{"parentId":"w1","key":"NET","value":"PWM_UH"}|
"#;
        let mut warnings = Vec::new();
        let idx = parse_epru_stream(epru, "FOC_Board", "hw/foc.epro2", "/abs/foc.epro2", &mut warnings).unwrap();
        assert!(warnings.is_empty());
        assert_eq!(idx.sheets.len(), 1);
        assert_eq!(idx.sheets[0].title, "SCH_Power");
        assert_eq!(idx.components.len(), 1);
        let u1 = &idx.components[0];
        assert_eq!(u1.designator, "U1");
        assert_eq!(u1.manufacturer_part.as_deref(), Some("STM32F407VGT6"));
        assert_eq!(u1.pins.len(), 1);
        assert_eq!(u1.pins[0].pin_number, "67");
        assert_eq!(u1.pins[0].pin_name, "PA8");
        assert_eq!(u1.pins[0].net_name.as_deref(), Some("PWM_UH"));
        assert_eq!(idx.nets.len(), 1);
        assert_eq!(idx.nets[0].name, "PWM_UH");
    }
}
