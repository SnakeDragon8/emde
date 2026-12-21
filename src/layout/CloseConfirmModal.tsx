import React, { useEffect } from "react";
import { AlertTriangle, X } from "lucide-react";
import { registerBlockingOverlay } from "@/utils/overlayBus";

export interface CloseConfirmState {
  title: string;
  description: string;
  files: string[];
  onSaveAndContinue: () => void;
  onDiscardAndContinue: () => void;
}

interface CloseConfirmModalProps {
  state: CloseConfirmState | null;
  onCancel: () => void;
}

export const CloseConfirmModal: React.FC<CloseConfirmModalProps> = ({ state, onCancel }) => {
  useEffect(() => {
    if (!state) return;
    const release = registerBlockingOverlay("close-confirm-modal");
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      release();
      window.removeEventListener("keydown", onKey);
    };
  }, [state, onCancel]);

  if (!state) return null;

  return (
    <div
      className="emde-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={state.title}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="emde-confirm-modal">
        <div className="emde-confirm-head">
          <div className="emde-confirm-title">
            <AlertTriangle size={17} className="emde-confirm-icon" />
            <h3>{state.title}</h3>
          </div>
          <button type="button" className="emde-icon-btn" onClick={onCancel} aria-label="取消">
            <X size={15} />
          </button>
        </div>
        <p className="emde-confirm-desc">{state.description}</p>
        {state.files.length > 0 && (
          <ul className="emde-confirm-list">
            {state.files.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
        )}
        <div className="emde-confirm-actions">
          <button type="button" className="emde-secondary-btn" onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="emde-danger-btn"
            onClick={state.onDiscardAndContinue}
          >
            不保存
          </button>
          <button
            type="button"
            className="emde-primary-btn"
            onClick={state.onSaveAndContinue}
          >
            保存并继续
          </button>
        </div>
      </div>
    </div>
  );
};
