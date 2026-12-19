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
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DefaultAbi {
    #[serde(default = "default_pointer_bits")]
    pub pointer_bits: u8,
    #[serde(default = "default_endian")]
    pub endian: String,
}

fn default_pointer_bits() -> u8 {
    32
}

fn default_endian() -> String {
    "little".to_string()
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
        fs::write(&gitignore_path, "cache/\n")?;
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
        fs::write(&config_path, format!("{content}\n"))?;
    }
    discover_workspace(workspace_root)
}

pub fn normalize_slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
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
}
