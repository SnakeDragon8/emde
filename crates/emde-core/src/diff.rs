use serde::{Deserialize, Serialize};
use similar::{ChangeTag, TextDiff};
use std::borrow::Cow;
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: String, // "equal" | "insert" | "delete"
    pub old_line: Option<usize>,
    pub new_line: Option<usize>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub id: String,
    pub old_start: usize,
    pub old_count: usize,
    pub new_start: usize,
    pub new_count: usize,
    pub header: String,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TextDiffResult {
    pub identical: bool,
    pub added: usize,
    pub removed: usize,
    pub hunks: Vec<DiffHunk>,
}

pub fn normalize_newlines(input: &str) -> String {
    if !input.contains('\r') {
        return input.to_string();
    }
    input.replace("\r\n", "\n").replace('\r', "\n")
}

pub fn normalize_newlines_cow(input: &str) -> Cow<'_, str> {
    if !input.contains('\r') {
        Cow::Borrowed(input)
    } else {
        Cow::Owned(input.replace("\r\n", "\n").replace('\r', "\n"))
    }
}

/// Compute unified grouped hunks between `old_text` and `new_text`.
pub fn compute_hunk_diff(
    old_text: &str,
    new_text: &str,
    context_lines: usize,
) -> TextDiffResult {
    let old_norm = normalize_newlines_cow(old_text);
    let new_norm = normalize_newlines_cow(new_text);

    if old_norm == new_norm {
        return TextDiffResult {
            identical: true,
            added: 0,
            removed: 0,
            hunks: Vec::new(),
        };
    }

    let diff = TextDiff::from_lines(old_norm.as_ref(), new_norm.as_ref());
    let mut hunks = Vec::new();
    let mut added = 0usize;
    let mut removed = 0usize;

    for (hunk_idx, group) in diff.grouped_ops(context_lines).into_iter().enumerate() {
        let first = match group.first() {
            Some(op) => op,
            None => continue,
        };
        let last = group.last().unwrap();

        let old_start = first.old_range().start + 1;
        let old_count = last.old_range().end - first.old_range().start;
        let new_start = first.new_range().start + 1;
        let new_count = last.new_range().end - first.new_range().start;

        let mut lines = Vec::new();
        for op in group {
            for change in diff.iter_changes(&op) {
                let kind = match change.tag() {
                    ChangeTag::Equal => "equal",
                    ChangeTag::Delete => {
                        removed += 1;
                        "delete"
                    }
                    ChangeTag::Insert => {
                        added += 1;
                        "insert"
                    }
                };
                let raw_line = change.value().trim_end_matches('\n').to_string();
                lines.push(DiffLine {
                    kind: kind.to_string(),
                    old_line: change.old_index().map(|i| i + 1),
                    new_line: change.new_index().map(|i| i + 1),
                    text: raw_line,
                });
            }
        }

        hunks.push(DiffHunk {
            id: format!("hunk-{hunk_idx}"),
            old_start,
            old_count,
            new_start,
            new_count,
            header: format!("@@ -{old_start},{old_count} +{new_start},{new_count} @@"),
            lines,
        });
    }

    TextDiffResult {
        identical: hunks.is_empty(),
        added,
        removed,
        hunks,
    }
}

/// Apply only the selected `accepted_hunk_ids` from `incoming_text` onto `base_text`.
/// Preserves the original line-ending style (`\r\n` vs `\n`) of `base_text`.
pub fn apply_selected_hunks(
    base_text: &str,
    incoming_text: &str,
    accepted_hunk_ids: &[String],
    context_lines: usize,
) -> String {
    let uses_crlf = base_text.contains("\r\n");
    let base_norm = normalize_newlines_cow(base_text);
    let inc_norm = normalize_newlines_cow(incoming_text);
    let accepted: HashSet<&str> = accepted_hunk_ids.iter().map(String::as_str).collect();

    if accepted.is_empty() || base_norm == inc_norm {
        return base_text.to_string();
    }

    let diff = TextDiff::from_lines(base_norm.as_ref(), inc_norm.as_ref());
    let groups = diff.grouped_ops(context_lines);
    let base_lines: Vec<&str> = base_norm.split_inclusive('\n').collect();
    let inc_lines: Vec<&str> = inc_norm.split_inclusive('\n').collect();

    let mut out = String::with_capacity(base_norm.len().max(inc_norm.len()));
    let mut cursor = 0usize;

    for (idx, group) in groups.into_iter().enumerate() {
        let Some(first) = group.first() else { continue };
        let last = group.last().unwrap();
        let old_range_start = first.old_range().start;
        let old_range_end = last.old_range().end;
        let new_range_start = first.new_range().start;
        let new_range_end = last.new_range().end;

        // Emit unchanged lines between previous hunk and this hunk
        if cursor < old_range_start {
            for line in &base_lines[cursor..old_range_start.min(base_lines.len())] {
                out.push_str(line);
            }
        }

        let hunk_id = format!("hunk-{idx}");
        if accepted.contains(hunk_id.as_str()) {
            for line in &inc_lines[new_range_start..new_range_end.min(inc_lines.len())] {
                out.push_str(line);
            }
        } else {
            for line in &base_lines[old_range_start..old_range_end.min(base_lines.len())] {
                out.push_str(line);
            }
        }
        cursor = old_range_end;
    }

    if cursor < base_lines.len() {
        for line in &base_lines[cursor..] {
            out.push_str(line);
        }
    }

    if uses_crlf {
        out.replace('\n', "\r\n")
    } else {
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_hunks_and_applies_selective_merge() {
        let base = "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n";
        let incoming = "line1\nLINE2_EXT\nline3\nline4\nline5\nline6\nline7\nline8\nLINE9_EXT\nline10\n";

        let res = compute_hunk_diff(base, incoming, 1);
        assert!(!res.identical);
        assert_eq!(res.hunks.len(), 2);
        assert_eq!(res.added, 2);
        assert_eq!(res.removed, 2);

        // Accept ONLY hunk-1 (line9), keep local line2
        let merged = apply_selected_hunks(base, incoming, &["hunk-1".to_string()], 1);
        assert!(merged.contains("line2\n"));
        assert!(merged.contains("LINE9_EXT\n"));
        assert!(!merged.contains("LINE2_EXT"));
    }

    #[test]
    fn treats_crlf_and_lf_identically() {
        let a = "alpha\r\nbeta\r\n";
        let b = "alpha\nbeta\n";
        let res = compute_hunk_diff(a, b, 2);
        assert!(res.identical);
        assert!(res.hunks.is_empty());
    }
}
