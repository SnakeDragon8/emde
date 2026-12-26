pub mod agent_rules;
pub mod anchor;
pub mod annotation;
pub mod diagram;
pub mod diff;
pub mod export_html;
pub mod fs;
pub mod highlights;
pub mod history;
pub mod proofread;
pub mod watcher;
pub mod workspace;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum EmdeError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Invalid path: {0}")]
    InvalidPath(String),
    #[error("Path escapes workspace root: {0}")]
    PathEscape(String),
    #[error("Workspace error: {0}")]
    Workspace(String),
}

pub type Result<T> = std::result::Result<T, EmdeError>;
