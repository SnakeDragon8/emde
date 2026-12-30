import React, { useEffect, useRef, useState } from "react";
import { Check, CheckCircle2, FileCode2, Info, RotateCcw, XCircle } from "lucide-react";
import type {
  EndiannessMode,
  HexAnalysisOverrides,
  HexAnalysisResult,
  HexSelectionInspection,
} from "@/types/emde";

const CRC_PRESETS: Array<{ id: string; label: string }> = [
  { id: "", label: "默认" },
  { id: "crc16-modbus", label: "CRC-16/MODBUS" },
  { id: "crc16-ccitt", label: "CRC-16/CCITT-FALSE" },
  { id: "crc16-xmodem", label: "CRC-16/XMODEM" },
  { id: "crc8-can", label: "CRC-8/CAN" },
  { id: "crc8", label: "CRC-8/SMBUS" },
  { id: "crc8-maxim", label: "CRC-8/MAXIM" },
  { id: "crc32", label: "CRC-32/IEEE" },
  { id: "crc32-mpeg2", label: "CRC-32/MPEG-2" },
  { id: "sum8", label: "SUM-8" },
  { id: "sum16-le", label: "SUM-16 LE" },
  { id: "xor8", label: "XOR-8" },
];

export interface HexInspectorPaneProps {
  label: string;
  byteLength: number;
  structName?: string;
  analysis?: HexAnalysisResult | null;
  selectionOffset?: number;
  selectionLength?: number;
  selectionInfo?: HexSelectionInspection | null;
  overrides?: HexAnalysisOverrides;
  onPreviewOverrides?: (next: HexAnalysisOverrides) => void;
  onWriteHeader?: (next: HexAnalysisOverrides) => void;
}

export const HexInspectorPane: React.FC<HexInspectorPaneProps> = ({
  label,
  structName,
  analysis,
  selectionOffset,
  selectionLength,
  selectionInfo,
  overrides,
  onPreviewOverrides,
  onWriteHeader,
}) => {
  const [draft, setDraft] = useState<HexAnalysisOverrides>(() => overrides ?? {});
  const [writtenToast, setWrittenToast] = useState(false);
  const previewTimerRef = useRef<number | null>(null);
  const pendingDraftRef = useRef<HexAnalysisOverrides | null>(null);

  const cancelPendingPreview = () => {
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    pendingDraftRef.current = null;
  };

  const flushPendingPreview = () => {
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    const pending = pendingDraftRef.current;
    if (pending) {
      pendingDraftRef.current = null;
      onPreviewOverrides?.(pending);
    }
  };

  useEffect(() => {
    return () => cancelPendingPreview();
  }, []);

  useEffect(() => {
    cancelPendingPreview();
    setDraft(overrides ?? {});
    setWrittenToast(false);
  }, [label, overrides]);

  const effectiveEndian: EndiannessMode = draft.endian ?? analysis?.endian ?? "little";
  const effectiveVerifyAlgo =
    draft.verifyAlgorithm ?? analysis?.directives.verifies[0]?.algorithm ?? "";
  const effectiveRange = draft.verifyRange ?? analysis?.directives.verifies[0]?.range ?? "";
  const effectiveTarget = draft.verifyTarget ?? analysis?.directives.verifies[0]?.target ?? "";
  const effectiveStruct = draft.structName ?? analysis?.boundStructName ?? structName ?? "";
  const effectivePacked =
    draft.packed ?? analysis?.directives.bind?.packed ?? undefined;

  const hasOverrides = Object.values(draft).some((v) => v !== undefined && v !== "");

  const updateDraft = (patch: Partial<HexAnalysisOverrides>, debounceMs = 0) => {
    const next: HexAnalysisOverrides = { ...draft, ...patch };
    setDraft(next);
    setWrittenToast(false);
    if (debounceMs > 0) {
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
      }
      pendingDraftRef.current = next;
      previewTimerRef.current = window.setTimeout(() => {
        previewTimerRef.current = null;
        pendingDraftRef.current = null;
        onPreviewOverrides?.(next);
      }, debounceMs);
    } else {
      cancelPendingPreview();
      onPreviewOverrides?.(next);
    }
  };

  const handleReset = () => {
    cancelPendingPreview();
    setDraft({});
    setWrittenToast(false);
    onPreviewOverrides?.({});
  };

  const handleWriteBack = () => {
    flushPendingPreview();
    if (!onWriteHeader) return;
    onWriteHeader(draft);
    setWrittenToast(true);
  };

  return (
    <div className="emde-prop-group emde-hex-inspector" data-testid="emde-hex-inspector">
      <div className="emde-prop-section no-top">
        <div className="emde-prop-section-title">解析设置</div>
        <div className="emde-hex-ctrl-grid">
          <label className="emde-hex-ctrl-row">
            <span>字节序</span>
            <div className="emde-hw-seg">
              <button
                type="button"
                className={`emde-hw-seg-btn${effectiveEndian === "little" ? " is-active" : ""}`}
                onClick={() => updateDraft({ endian: "little" })}
              >
                LE
              </button>
              <button
                type="button"
                className={`emde-hw-seg-btn${effectiveEndian === "big" ? " is-active" : ""}`}
                onClick={() => updateDraft({ endian: "big" })}
              >
                BE
              </button>
            </div>
          </label>

          <label className="emde-hex-ctrl-row">
            <span>结构体</span>
            <input
              type="text"
              className="emde-hex-ctrl-input"
              placeholder="输入结构体名"
              value={effectiveStruct}
              onChange={(e) => updateDraft({ structName: e.target.value || undefined }, 250)}
              onBlur={flushPendingPreview}
            />
          </label>

          {effectiveStruct && (
            <label className="emde-hex-ctrl-row">
              <span>对齐</span>
              <div className="emde-hw-seg">
                <button
                  type="button"
                  className={`emde-hw-seg-btn${effectivePacked !== true ? " is-active" : ""}`}
                  onClick={() => updateDraft({ packed: false })}
                >
                  自然
                </button>
                <button
                  type="button"
                  className={`emde-hw-seg-btn${effectivePacked === true ? " is-active" : ""}`}
                  onClick={() => updateDraft({ packed: true })}
                >
                  Pack(1)
                </button>
              </div>
            </label>
          )}

          <label className="emde-hex-ctrl-row">
            <span>校验</span>
            <select
              className="emde-hex-ctrl-select"
              value={effectiveVerifyAlgo}
              onChange={(e) => updateDraft({ verifyAlgorithm: e.target.value || undefined })}
            >
              {CRC_PRESETS.map((p) => (
                <option key={p.id || "none"} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>

          {effectiveVerifyAlgo && (
            <>
              <label className="emde-hex-ctrl-row" title="参与校验的字节范围，如 0..-2（负数从末尾倒数）">
                <span>校验范围</span>
                <input
                  type="text"
                  className="emde-hex-ctrl-input"
                  placeholder="0..-2"
                  value={effectiveRange}
                  onChange={(e) => updateDraft({ verifyRange: e.target.value || undefined }, 250)}
                  onBlur={flushPendingPreview}
                />
              </label>
              <label className="emde-hex-ctrl-row" title="存放校验值的字节位置，如 -2..（末尾 2 字节）">
                <span>校验字节</span>
                <input
                  type="text"
                  className="emde-hex-ctrl-input"
                  placeholder="-2.."
                  value={effectiveTarget}
                  onChange={(e) => updateDraft({ verifyTarget: e.target.value || undefined }, 250)}
                  onBlur={flushPendingPreview}
                />
              </label>
            </>
          )}
        </div>

        {analysis && analysis.verifications.length > 0 && (
          <div className="emde-hex-insp-verify-list">
            {analysis.verifications.map((v, idx) => (
              <div key={idx} className={`emde-hex-insp-verify is-${v.status}`}>
                {v.status === "pass" ? (
                  <CheckCircle2 size={13} />
                ) : v.status === "computedOnly" ? (
                  <Info size={13} />
                ) : (
                  <XCircle size={13} />
                )}
                <span>
                  {v.algorithm.toUpperCase()} {v.computedHex}
                  {v.expectedHex && v.status === "fail" ? ` ≠ ${v.expectedHex}` : ""}
                </span>
              </div>
            ))}
          </div>
        )}

        {onWriteHeader && (
          <div className="emde-hex-ctrl-actions">
            <button
              type="button"
              className="emde-hex-action-btn is-primary"
              disabled={!hasOverrides}
              onClick={handleWriteBack}
            >
              {writtenToast ? <Check size={13} /> : <FileCode2 size={13} />}
              <span>{writtenToast ? "已写回" : "写回源码"}</span>
            </button>
            <button
              type="button"
              className="emde-hex-action-btn"
              disabled={!hasOverrides}
              onClick={handleReset}
              title="还原"
            >
              <RotateCcw size={13} />
            </button>
          </div>
        )}
      </div>

      {selectionInfo && (
        <div className="emde-prop-section">
          <div className="emde-prop-section-title">
            {(() => {
              const start = selectionOffset ?? selectionInfo.offset;
              const len = Math.max(1, selectionLength ?? selectionInfo.length);
              const range = len > 1 ? `[${start}:${start + len - 1}]` : `[${start}]`;
              return `选区 ${range} · ${len} B · ${selectionInfo.endian === "big" ? "BE" : "LE"}`;
            })()}
          </div>
          <div className="emde-prop-kv-card emde-hex-conv-card">
            <div className="emde-prop-kv-row">
              <span className="emde-prop-kv-key">HEX</span>
              <span className="emde-prop-kv-val">{selectionInfo.hexBytes}</span>
            </div>
            {selectionInfo.u8Val !== null && selectionInfo.u8Val !== undefined && (
              <div className="emde-prop-kv-row">
                <span className="emde-prop-kv-key">u8 / i8</span>
                <span className="emde-prop-kv-val">
                  {selectionInfo.u8Val} / {selectionInfo.i8Val}
                </span>
              </div>
            )}
            {selectionInfo.u16Val !== null && selectionInfo.u16Val !== undefined && (
              <div className="emde-prop-kv-row">
                <span className="emde-prop-kv-key">u16 / i16</span>
                <span className="emde-prop-kv-val">
                  {selectionInfo.u16Val} / {selectionInfo.i16Val}
                </span>
              </div>
            )}
            {selectionInfo.u32Val !== null && selectionInfo.u32Val !== undefined && (
              <div className="emde-prop-kv-row">
                <span className="emde-prop-kv-key">u32 / i32</span>
                <span className="emde-prop-kv-val">
                  {selectionInfo.u32Val} / {selectionInfo.i32Val}
                </span>
              </div>
            )}
            {selectionInfo.u64Val && (
              <div className="emde-prop-kv-row">
                <span className="emde-prop-kv-key">u64</span>
                <span className="emde-prop-kv-val">{selectionInfo.u64Val}</span>
              </div>
            )}
            {selectionInfo.f32Val && (
              <div className="emde-prop-kv-row">
                <span className="emde-prop-kv-key">f32</span>
                <span className="emde-prop-kv-val">{selectionInfo.f32Val}</span>
              </div>
            )}
            {selectionInfo.f64Val && (
              <div className="emde-prop-kv-row">
                <span className="emde-prop-kv-key">f64</span>
                <span className="emde-prop-kv-val">{selectionInfo.f64Val}</span>
              </div>
            )}
            {selectionInfo.qFormats.map((q) => (
              <div key={q.label} className="emde-prop-kv-row">
                <span className="emde-prop-kv-key">{q.label}</span>
                <span className="emde-prop-kv-val">{q.formatted}</span>
              </div>
            ))}
            <div className="emde-prop-kv-row">
              <span className="emde-prop-kv-key">ASCII</span>
              <span className="emde-prop-kv-val">{selectionInfo.asciiPreview}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
