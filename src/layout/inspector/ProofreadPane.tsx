import React from "react";
import { AlertCircle, AlertTriangle, Check, Info } from "lucide-react";
import type { ProofreadIssue } from "@/types/emde";

interface ProofreadPaneProps {
  issues: ProofreadIssue[];
  onJumpIssueLine: (line: number) => void;
}

export const ProofreadPane: React.FC<ProofreadPaneProps> = React.memo(
  ({ issues, onJumpIssueLine }) => {
    if (issues.length === 0) {
      return (
        <div className="emde-empty-ok">
          <Check size={15} />
          <span>无异常</span>
        </div>
      );
    }

    return (
      <div className="emde-issue-list">
        {issues.map((issue) => (
          <button
            key={issue.id}
            type="button"
            className={`emde-issue-card severity-${issue.severity}`}
            onClick={() => onJumpIssueLine(issue.line)}
          >
            <div className="emde-issue-head">
              {issue.severity === "error" ? (
                <AlertCircle size={13.5} />
              ) : issue.severity === "warning" ? (
                <AlertTriangle size={13.5} />
              ) : (
                <Info size={13.5} />
              )}
              <span className="emde-issue-line">L{issue.line}</span>
              <span className="emde-issue-title">{issue.title}</span>
            </div>
          </button>
        ))}
      </div>
    );
  }
);
