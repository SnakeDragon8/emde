import React, { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  FileCode2,
  FolderOpen,
  MonitorCog,
  Terminal,
  X,
} from "lucide-react";
import { bridge } from "@/services/bridge";
import type { WindowsIntegrationStatus } from "@/types/emde";
import { registerBlockingOverlay } from "@/utils/overlayBus";

interface DesktopIntegrationModalProps {
  open: boolean;
  onClose: () => void;
  onToast: (message: string, tone?: "info" | "success" | "warning") => void;
}

export const DesktopIntegrationModal: React.FC<DesktopIntegrationModalProps> = ({
  open,
  onClose,
  onToast,
}) => {
  const [status, setStatus] = useState<WindowsIntegrationStatus | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await bridge.getWindowsIntegrationStatus();
      setStatus(next);
    } catch (err) {
      onToast(`读取系统集成状态失败：${String(err)}`, "warning");
    }
  }, [onToast]);

  useEffect(() => {
    if (!open) return;
    const release = registerBlockingOverlay("desktop-integration-modal", { onEscape: onClose });
    void refresh();

    const onFocus = () => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      release();
      window.removeEventListener("focus", onFocus);
    };
  }, [open, onClose, refresh]);

  if (!open) return null;

  const runToggle = async (
    key: string,
    fn: () => Promise<WindowsIntegrationStatus>,
    okMsg: string
  ) => {
    if (busyKey) return;
    setBusyKey(key);
    try {
      const next = await fn();
      setStatus(next);
      onToast(okMsg, "success");
    } catch (err) {
      onToast(`操作失败：${String(err)}`, "warning");
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenDefaultApps = async () => {
    try {
      if (status && !status.fileAssocRegistered) {
        const next = await bridge.setWindowsFileAssociations(true);
        setStatus(next);
      }
      await bridge.openWindowsDefaultApps();
      onToast("已在系统设置中打开默认应用，搜索 .md 并选择 EMDE 即可设为默认", "info");
    } catch (err) {
      onToast(`无法打开默认应用设置：${String(err)}`, "warning");
    }
  };

  return (
    <div
      className="emde-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Windows 系统集成"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="emde-desktop-modal">
        <div className="emde-desktop-modal-head">
          <div className="emde-desktop-modal-title">
            <img src="/emde-icon.svg" alt="" className="emde-desktop-modal-logo" />
            <div>
              <h3>Windows 系统集成</h3>
              <p>注册当前用户级关联（无需管理员权限，安装版与便携版均可用）</p>
            </div>
          </div>
          <button
            type="button"
            className="emde-icon-btn"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <div className="emde-desktop-modal-body">
          {!status ? (
            <div className="emde-desktop-loading">正在检测系统状态…</div>
          ) : !status.supported ? (
            <div className="emde-desktop-loading">
              当前处于浏览器预览或非 Windows 环境，请在 Windows 桌面端中使用系统集成功能。
            </div>
          ) : (
            <>
              <div
                className={`emde-desktop-default-banner ${
                  status.isDefaultMd ? "is-active" : ""
                }`}
              >
                <div className="emde-desktop-banner-left">
                  {status.isDefaultMd ? (
                    <CheckCircle2 size={18} className="emde-desktop-ok-icon" />
                  ) : (
                    <MonitorCog size={18} className="emde-desktop-warn-icon" />
                  )}
                  <div>
                    <div className="emde-desktop-banner-title">
                      当前 <code>.md</code> 默认打开方式：<strong>{status.defaultMdLabel}</strong>
                    </div>
                    <div className="emde-desktop-banner-sub">
                      {status.isDefaultMd
                        ? "双击资源管理器中的 Markdown 文件将直接由 EMDE 打开并复用当前窗口。"
                        : "先开启下方文件关联，再点击右侧按钮在 Windows 默认应用中将 .md 设为 EMDE。"}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="emde-primary-btn emde-desktop-action-btn"
                  onClick={() => void handleOpenDefaultApps()}
                >
                  <ExternalLink size={13.5} />
                  <span>{status.isDefaultMd ? "默认应用设置" : "设为默认 .md"}</span>
                </button>
              </div>

              <div className="emde-desktop-rows">
                <div className="emde-desktop-row">
                  <div className="emde-desktop-row-info">
                    <div className="emde-desktop-row-title">
                      <FileCode2 size={15} />
                      <span>Markdown 文件关联与专属图标</span>
                    </div>
                    <div className="emde-desktop-row-desc">
                      为 <code>.md / .markdown / .mdown / .mkd</code> 注册 EMDE 打开方式与自定义文档图标，并把常用 C/C++/汇编后缀加入「打开方式」候选。
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`emde-switch-btn ${status.fileAssocRegistered ? "is-on" : ""}`}
                    disabled={busyKey !== null}
                    onClick={() =>
                      void runToggle(
                        "assoc",
                        () => bridge.setWindowsFileAssociations(!status.fileAssocRegistered),
                        status.fileAssocRegistered
                          ? "已取消 EMDE 文件关联注册"
                          : "已注册 .md 打开方式与文档图标"
                      )
                    }
                  >
                    {status.fileAssocRegistered ? "已注册" : "未注册"}
                  </button>
                </div>

                <div className="emde-desktop-row">
                  <div className="emde-desktop-row-info">
                    <div className="emde-desktop-row-title">
                      <FolderOpen size={15} />
                      <span>资源管理器右键「使用 EMDE 打开」</span>
                    </div>
                    <div className="emde-desktop-row-desc">
                      在任意文件、文件夹及目录空白处的右键菜单添加「使用 EMDE 打开」（带 EMDE 图标）。
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`emde-switch-btn ${status.contextMenuRegistered ? "is-on" : ""}`}
                    disabled={busyKey !== null}
                    onClick={() =>
                      void runToggle(
                        "ctx",
                        () => bridge.setWindowsContextMenu(!status.contextMenuRegistered),
                        status.contextMenuRegistered
                          ? "已移除资源管理器右键菜单"
                          : "已添加资源管理器右键「使用 EMDE 打开」"
                      )
                    }
                  >
                    {status.contextMenuRegistered ? "已开启" : "未开启"}
                  </button>
                </div>

                <div className="emde-desktop-row">
                  <div className="emde-desktop-row-info">
                    <div className="emde-desktop-row-title">
                      <Terminal size={15} />
                      <span>终端命令 <code>emde</code>（用户 PATH）</span>
                    </div>
                    <div className="emde-desktop-row-desc">
                      注册后可在 PowerShell / CMD 中直接执行 <code>emde README.md</code> 或 <code>emde .</code>（新开终端生效）。
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`emde-switch-btn ${status.cliPathRegistered ? "is-on" : ""}`}
                    disabled={busyKey !== null}
                    onClick={() =>
                      void runToggle(
                        "cli",
                        () => bridge.setWindowsCliPath(!status.cliPathRegistered),
                        status.cliPathRegistered
                          ? "已从用户 PATH 移除 emde 命令"
                          : "已注册终端命令 emde（新开终端生效）"
                      )
                    }
                  >
                    {status.cliPathRegistered ? "已开启" : "未开启"}
                  </button>
                </div>
              </div>

              <div className="emde-desktop-foot">
                <span>当前绑定程序：</span>
                <code title={status.exePath}>{status.exePath}</code>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
