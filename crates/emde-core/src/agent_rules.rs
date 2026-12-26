//! Idempotent generator for EMDE AI Agent collaboration rules (`AGENTS.md` / `CLAUDE.md` / `.cursor/rules/emde.mdc`).

use crate::fs::{atomic_write, read_text_auto_encoding, resolve_within_workspace};
use crate::workspace::normalize_slashes;
use crate::{EmdeError, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;

const START_MARKER: &str = "<!-- emde:agent-rules:start -->";
const END_MARKER: &str = "<!-- emde:agent-rules:end -->";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AgentRuleTarget {
    AgentsMd,
    ClaudeMd,
    CursorRule,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRuleWriteResult {
    pub rel_path: String,
    pub abs_path: String,
    pub updated_existing: bool,
}

fn rules_body() -> String {
    format!(
        r#"{START_MARKER}
## EMDE 嵌入式文档与分层标注约定

本仓库使用 **EMDE** 维护嵌入式技术文档，所有扩展均基于标准 Markdown，生成或修改文档时请遵守以下格式：

1. **硬件框图 / 原理图分层标注（`.emde.ann.json`）**
   - 保持原始底图（`.emde/assets/`）不可变；标注数据统一写入 `.emde/annotations/<name>.emde.ann.json`，并在 `.md` 中通过标准图片链接引用：
     `![标题](../.emde/annotations/<name>.annotated.png#emde-ann=<name>.emde.ann.json)`
   - 坐标系严格使用 **`0~1000` 归一化千分比坐标**（`rect: [x1, y1, x2, y2]`、`from/to: [x, y]`、`point: [x, y]`），与图片物理像素解耦。
   - 支持 `type`: `box` / `arrow` / `highlight` / `callout`，可选附加 `links: {{ "symbol": "...", "reg": "PERIPH->REG", "net": "..." }}`。
2. **字节流与协议帧（```` ```hex ```` / ```` ```hexdiff ````）**
   - 优先通过 `# bind: struct <Name> (from: <header.h>, endian: le|be, packed: true)` 绑定真实 C 结构体，或用 `# fields:` 声明变长/位域/条件/TLV 字段；使用 `# verify: crc16-modbus range=0..-2 target=-2..` 校验。
3. **芯片寄存器（```` ```reg ```` / ```` ```regdiff ````）**
   - 顶部写 `# svd: auto`，随后写 `PERIPH->REG = 0x...`；对比预期与实测使用 ```` ```regdiff ```` 并填写 `expect:` 与 `actual:`。
4. **数字时序图（```` ```wavedrom ````）**
   - 使用标准 WaveJSON 格式描述时钟、总线与控制信号波形。
{END_MARKER}"#
    )
}

pub fn generate_agent_rules_file(
    workspace_root: &Path,
    target: AgentRuleTarget,
) -> Result<AgentRuleWriteResult> {
    let rel_path = match target {
        AgentRuleTarget::AgentsMd => "AGENTS.md",
        AgentRuleTarget::ClaudeMd => "CLAUDE.md",
        AgentRuleTarget::CursorRule => ".cursor/rules/emde.mdc",
    };

    let full = resolve_within_workspace(workspace_root, rel_path)?;
    let block = rules_body();

    let (next_content, updated_existing) = if full.is_file() {
        let existing = read_text_auto_encoding(&full)?;
        if let (Some(start), Some(end)) = (existing.find(START_MARKER), existing.find(END_MARKER)) {
            if start <= end {
                let after_end = end + END_MARKER.len();
                let mut rebuilt = String::with_capacity(existing.len() + block.len());
                rebuilt.push_str(&existing[..start]);
                rebuilt.push_str(&block);
                rebuilt.push_str(&existing[after_end..]);
                (rebuilt, true)
            } else {
                return Err(EmdeError::Workspace(
                    "目标文件中的 EMDE 规则标记顺序损坏，请手动清理后重试".to_string(),
                ));
            }
        } else {
            let sep = if existing.ends_with('\n') { "\n" } else { "\n\n" };
            (format!("{existing}{sep}{block}\n"), false)
        }
    } else if target == AgentRuleTarget::CursorRule {
        let frontmatter =
            "---\ndescription: EMDE embedded Markdown hardware diagrams, annotations, hex and register conventions\nalwaysApply: false\n---\n\n";
        (format!("{frontmatter}{block}\n"), false)
    } else {
        (format!("{block}\n"), false)
    };

    atomic_write(&full, next_content.as_bytes())?;

    Ok(AgentRuleWriteResult {
        rel_path: rel_path.to_string(),
        abs_path: normalize_slashes(&full),
        updated_existing,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn generates_and_updates_agent_rules_idempotently() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        std::fs::write(ws.join("AGENTS.md"), "# Existing Project Rules\n\nKeep clean.\n").unwrap();

        let first = generate_agent_rules_file(ws, AgentRuleTarget::AgentsMd).unwrap();
        assert!(!first.updated_existing);
        let content1 = std::fs::read_to_string(ws.join("AGENTS.md")).unwrap();
        assert!(content1.contains("# Existing Project Rules"));
        assert!(content1.contains(START_MARKER));

        let second = generate_agent_rules_file(ws, AgentRuleTarget::AgentsMd).unwrap();
        assert!(second.updated_existing);
        let content2 = std::fs::read_to_string(ws.join("AGENTS.md")).unwrap();
        assert_eq!(content1, content2);
    }
}
