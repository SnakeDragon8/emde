use crate::{EmdeError, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConfig {
    #[serde(default = "default_schema_version")]
    pub schema_version: String,
    #[serde(default)]
    pub project_root: Option<String>,
    #[serde(default)]
    pub code: Option<CodeConfig>,
    #[serde(default)]
    pub hardware: Option<HardwareConfig>,
    #[serde(default)]
    pub toolchain: Option<ToolchainConfig>,
}

fn default_schema_version() -> String {
    "1.0".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodeConfig {
    #[serde(default)]
    pub compile_commands: Option<String>,
    #[serde(default)]
    pub ide_project: Option<String>,
    #[serde(default)]
    pub extra_args: Vec<String>,
    #[serde(default)]
    pub default_headers: Vec<String>,
    /// Optional directories (relative to `projectRoot`/`workspaceRoot` or directory names such as
    /// `"Drivers/CMSIS/DSP"`, `"Middlewares/Third_Party"`) excluded from source scanning & indexing.
    #[serde(default)]
    pub exclude_dirs: Vec<String>,
    /// Controls whether `defaultHeaders` are injected into unanchored Markdown virtual `clangd` TUs.
    /// Set `false` in large HAL workspaces (e.g. STM32 HAL `main.h` with 19k+ macros) to avoid
    /// repeating heavy PCH rebuilds per Markdown snippet while keeping static symbol lookup full.
    #[serde(default)]
    pub virtual_default_headers: Option<bool>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum Endianness {
    #[default]
    Little,
    Big,
}

impl Endianness {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Little => "little",
            Self::Big => "big",
        }
    }

    pub fn from_lossy(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("big") || raw.trim().eq_ignore_ascii_case("be") {
            Self::Big
        } else {
            Self::Little
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DefaultAbi {
    #[serde(default = "default_pointer_bits")]
    pub pointer_bits: u8,
    #[serde(default)]
    pub endian: Endianness,
}

impl Default for DefaultAbi {
    fn default() -> Self {
        Self {
            pointer_bits: default_pointer_bits(),
            endian: Endianness::Little,
        }
    }
}

fn default_pointer_bits() -> u8 {
    32
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HardwareConfig {
    #[serde(default)]
    pub svd_paths: Vec<String>,
    #[serde(default)]
    pub eda_projects: Vec<String>,
    #[serde(default)]
    pub netlists: Vec<String>,
    #[serde(default)]
    pub datasheets_dir: Option<String>,
    #[serde(default)]
    pub default_abi: Option<DefaultAbi>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolchainConfig {
    #[serde(default)]
    pub compiler: Option<String>,
    #[serde(default)]
    pub flags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDiscovery {
    pub workspace_root: String,
    pub config_path: Option<String>,
    pub has_config: bool,
    pub config: WorkspaceConfig,
}

/// Walk upward from `start_path` (file or directory) to locate the nearest `.emde/workspace.json`.
pub fn discover_workspace(start_path: &Path) -> Result<WorkspaceDiscovery> {
    let start_dir = if start_path.is_file() {
        start_path
            .parent()
            .ok_or_else(|| EmdeError::InvalidPath(start_path.display().to_string()))?
            .to_path_buf()
    } else {
        start_path.to_path_buf()
    };

    let mut current = start_dir.clone();
    loop {
        let candidate = current.join(".emde").join("workspace.json");
        if candidate.is_file() {
            let raw = fs::read_to_string(&candidate)?;
            let config: WorkspaceConfig = serde_json::from_str(&raw)?;
            return Ok(WorkspaceDiscovery {
                workspace_root: normalize_slashes(&current),
                config_path: Some(normalize_slashes(&candidate)),
                has_config: true,
                config,
            });
        }
        match current.parent() {
            Some(parent) => current = parent.to_path_buf(),
            None => break,
        }
    }

    Ok(WorkspaceDiscovery {
        workspace_root: normalize_slashes(&start_dir),
        config_path: None,
        has_config: false,
        config: WorkspaceConfig::default(),
    })
}

/// Ensure `.emde/` directory layout exists with `.emde/.gitignore` ignoring `cache/`.
pub fn ensure_emde_layout(workspace_root: &Path) -> Result<PathBuf> {
    let emde_dir = workspace_root.join(".emde");
    for sub in ["assets", "diagrams", "annotations", "cache"] {
        fs::create_dir_all(emde_dir.join(sub))?;
    }
    let gitignore_path = emde_dir.join(".gitignore");
    if !gitignore_path.exists() {
        crate::fs::atomic_write(&gitignore_path, b"cache/\n")?;
    }
    Ok(emde_dir)
}

/// Write a default `.emde/workspace.json` if not present.
pub fn init_workspace_config(workspace_root: &Path) -> Result<WorkspaceDiscovery> {
    let emde_dir = ensure_emde_layout(workspace_root)?;
    let config_path = emde_dir.join("workspace.json");
    if !config_path.exists() {
        let config = WorkspaceConfig {
            schema_version: "1.0".to_string(),
            project_root: None,
            code: None,
            hardware: Some(HardwareConfig {
                default_abi: Some(DefaultAbi::default()),
                ..Default::default()
            }),
            toolchain: None,
        };
        let content = serde_json::to_string_pretty(&config)?;
        crate::fs::atomic_write(&config_path, format!("{content}\n").as_bytes())?;
    }
    discover_workspace(workspace_root)
}

pub fn normalize_slashes(path: &Path) -> String {
    crate::fs::normalize_slashes(path)
}

fn deep_merge_json(target: &mut serde_json::Value, patch: serde_json::Value) {
    match (target, patch) {
        (serde_json::Value::Object(t_map), serde_json::Value::Object(p_map)) => {
            for (k, v) in p_map {
                if v.is_null() {
                    t_map.remove(&k);
                } else {
                    deep_merge_json(t_map.entry(k).or_insert(serde_json::Value::Null), v);
                }
            }
        }
        (slot, replacement) => *slot = replacement,
    }
}

/// Atomically patch `.emde/workspace.json` while preserving unknown forward-compatible fields.
pub fn patch_workspace_config(
    workspace_root: &Path,
    patch: serde_json::Value,
) -> Result<WorkspaceDiscovery> {
    let emde_dir = ensure_emde_layout(workspace_root)?;
    let config_path = emde_dir.join("workspace.json");
    let mut base_json = if config_path.is_file() {
        let raw = crate::fs::read_text_auto_encoding(&config_path)?;
        serde_json::from_str::<serde_json::Value>(&raw)?
    } else {
        serde_json::to_value(WorkspaceConfig {
            schema_version: "1.0".to_string(),
            ..Default::default()
        })?
    };
    deep_merge_json(&mut base_json, patch);
    // Validate merged config parses cleanly before writing
    let _: WorkspaceConfig = serde_json::from_value(base_json.clone())?;
    let serialized = serde_json::to_string_pretty(&base_json)?;
    crate::fs::atomic_write(&config_path, format!("{serialized}\n").as_bytes())?;
    discover_workspace(workspace_root)
}

fn parse_inline_yaml_list(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if let Some(inner) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        return inner
            .split(',')
            .map(|s| s.trim().trim_matches('"').trim_matches('\'').to_string())
            .filter(|s| !s.is_empty())
            .collect();
    }
    let single = trimmed.trim_matches('"').trim_matches('\'').to_string();
    if single.is_empty() {
        Vec::new()
    } else {
        vec![single]
    }
}

/// Merge document-level YAML frontmatter overrides (`projectRoot`, `svdPaths`, `datasheetsDir`,
/// `pointerBits`, `endian`, `extraArgs`, `defaultHeaders`) onto a workspace base configuration
/// (per `docs/02-文档格式与扩展协议.md` §2: single-document config overrides workspace defaults).
pub fn merge_frontmatter_overrides(base: &WorkspaceConfig, frontmatter_yaml: &str) -> WorkspaceConfig {
    let mut out = base.clone();
    for raw_line in frontmatter_yaml.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line == "---" {
            continue;
        }
        let Some((key_raw, val_raw)) = line.split_once(':') else {
            continue;
        };
        let key = key_raw.trim();
        let val = val_raw.trim().trim_matches('"').trim_matches('\'');
        if val.is_empty() {
            continue;
        }
        match key {
            "projectRoot" => out.project_root = Some(val.to_string()),
            "datasheetsDir" => {
                out.hardware
                    .get_or_insert_with(HardwareConfig::default)
                    .datasheets_dir = Some(val.to_string());
            }
            "svdPaths" | "svd" => {
                let list = parse_inline_yaml_list(val_raw);
                if !list.is_empty() {
                    out.hardware
                        .get_or_insert_with(HardwareConfig::default)
                        .svd_paths = list;
                }
            }
            "pointerBits" => {
                if let Ok(bits) = val.parse::<u8>() {
                    if bits == 32 || bits == 64 {
                        out.hardware
                            .get_or_insert_with(HardwareConfig::default)
                            .default_abi
                            .get_or_insert_with(DefaultAbi::default)
                            .pointer_bits = bits;
                    }
                }
            }
            "endian" => {
                out.hardware
                    .get_or_insert_with(HardwareConfig::default)
                    .default_abi
                    .get_or_insert_with(DefaultAbi::default)
                    .endian = Endianness::from_lossy(val);
            }
            "extraArgs" => {
                let list = parse_inline_yaml_list(val_raw);
                if !list.is_empty() {
                    out.code.get_or_insert_with(CodeConfig::default).extra_args = list;
                }
            }
            "defaultHeaders" => {
                let list = parse_inline_yaml_list(val_raw);
                if !list.is_empty() {
                    out.code
                        .get_or_insert_with(CodeConfig::default)
                        .default_headers = list;
                }
            }
            "excludeDirs" => {
                let list = parse_inline_yaml_list(val_raw);
                if !list.is_empty() {
                    out.code
                        .get_or_insert_with(CodeConfig::default)
                        .exclude_dirs = list;
                }
            }
            "virtualDefaultHeaders" => {
                let low = val.to_ascii_lowercase();
                if matches!(low.as_str(), "false" | "0" | "off" | "no") {
                    out.code
                        .get_or_insert_with(CodeConfig::default)
                        .virtual_default_headers = Some(false);
                } else if matches!(low.as_str(), "true" | "1" | "on" | "yes") {
                    out.code
                        .get_or_insert_with(CodeConfig::default)
                        .virtual_default_headers = Some(true);
                }
            }
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn discovers_nearest_workspace_json_upward() {
        let dir = tempdir().unwrap();
        let emde_dir = dir.path().join(".emde");
        fs::create_dir_all(&emde_dir).unwrap();
        fs::write(
            emde_dir.join("workspace.json"),
            r#"{
              "schemaVersion": "1.0",
              "projectRoot": "../firmware",
              "hardware": {
                "svdPaths": ["../firmware/STM32F407.svd"],
                "defaultAbi": { "pointerBits": 32, "endian": "little" }
              }
            }"#,
        )
        .unwrap();

        let nested = dir.path().join("docs").join("sub");
        fs::create_dir_all(&nested).unwrap();
        let md_file = nested.join("uart.md");
        fs::write(&md_file, "# UART").unwrap();

        let found = discover_workspace(&md_file).unwrap();
        assert!(found.has_config);
        assert_eq!(found.config.project_root.as_deref(), Some("../firmware"));
        assert_eq!(
            found.config.hardware.unwrap().svd_paths,
            vec!["../firmware/STM32F407.svd"]
        );
    }

    #[test]
    fn ensures_emde_layout_and_gitignore() {
        let dir = tempdir().unwrap();
        let emde_dir = ensure_emde_layout(dir.path()).unwrap();
        assert!(emde_dir.join("assets").is_dir());
        assert!(emde_dir.join("diagrams").is_dir());
        assert!(emde_dir.join("annotations").is_dir());
        assert!(emde_dir.join("cache").is_dir());
        assert_eq!(
            fs::read_to_string(emde_dir.join(".gitignore")).unwrap(),
            "cache/\n"
        );
    }

    #[test]
    fn merges_frontmatter_overrides_and_patches_config_preserving_unknown_fields() {
        let dir = tempdir().unwrap();
        let emde_dir = ensure_emde_layout(dir.path()).unwrap();
        fs::write(
            emde_dir.join("workspace.json"),
            r#"{"schemaVersion":"1.0","futureFlag":true,"hardware":{"defaultAbi":{"pointerBits":32,"endian":"little"}}}"#,
        )
        .unwrap();

        let patched = patch_workspace_config(
            dir.path(),
            serde_json::json!({
                "projectRoot": "../fw",
                "hardware": { "defaultAbi": { "endian": "big" } }
            }),
        )
        .unwrap();
        assert_eq!(patched.config.project_root.as_deref(), Some("../fw"));
        assert_eq!(
            patched.config.hardware.as_ref().unwrap().default_abi.as_ref().unwrap().endian,
            Endianness::Big
        );
        let raw_after = fs::read_to_string(emde_dir.join("workspace.json")).unwrap();
        assert!(raw_after.contains("\"futureFlag\": true"));

        let merged = merge_frontmatter_overrides(
            &patched.config,
            "pointerBits: 64\nendian: little\nsvdPaths: [\"STM32H7.svd\"]\ndefaultHeaders: [\"Core/Inc/main.h\"]\nexcludeDirs: [\"Drivers/CMSIS/DSP\", \"Middlewares\"]\nvirtualDefaultHeaders: false\n",
        );
        let abi = merged.hardware.as_ref().unwrap().default_abi.as_ref().unwrap();
        assert_eq!(abi.pointer_bits, 64);
        assert_eq!(abi.endian, Endianness::Little);
        assert_eq!(merged.hardware.as_ref().unwrap().svd_paths, vec!["STM32H7.svd"]);
        let code_cfg = merged.code.as_ref().unwrap();
        assert_eq!(code_cfg.default_headers, vec!["Core/Inc/main.h"]);
        assert_eq!(code_cfg.exclude_dirs, vec!["Drivers/CMSIS/DSP", "Middlewares"]);
        assert_eq!(code_cfg.virtual_default_headers, Some(false));
    }
}
