import React from "react";
import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import type { ToastItem } from "@/types/emde";

interface ToastHostProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export const ToastHost: React.FC<ToastHostProps> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;
  return (
    <div className="emde-toast-host" data-testid="toast-host">
      {toasts.map((t) => {
        const tone = t.tone || "info";
        return (
          <div key={t.id} className={`emde-toast tone-${tone}`}>
            <span className="emde-toast-icon" aria-hidden="true">
              {tone === "success" ? (
                <CheckCircle2 size={14} />
              ) : tone === "warning" ? (
                <AlertTriangle size={14} />
              ) : (
                <Info size={14} />
              )}
            </span>
            <span className="emde-toast-msg">{t.message}</span>
            {t.actionLabel && t.onAction && (
              <button
                type="button"
                className="emde-toast-action"
                onClick={() => {
                  t.onAction?.();
                  onDismiss(t.id);
                }}
              >
                {t.actionLabel}
              </button>
            )}
            <button
              type="button"
              className="emde-toast-close"
              onClick={() => onDismiss(t.id)}
              aria-label="关闭提示"
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
