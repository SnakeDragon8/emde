import React from "react";
import { Cpu, FolderOpen } from "lucide-react";
import type { SvdChipSummary, SvdLookupHit, SvdPeripheralSummary } from "@/types/emde";
import { formatAccessBadge } from "@/viewer/reg/regRewrite";

export interface SvdInspectorPaneProps {
  peripheral: string;
  register?: string;
  address?: string;
  resetValue?: string;
  hit?: SvdLookupHit | null;
  chips?: SvdChipSummary[];
  peripherals?: SvdPeripheralSummary[];
  onSelectRegister?: (query: string) => void;
  onSelectChip?: (chipId: string) => void;
  onMountSvd?: () => void;
}

export const SvdInspectorPane: React.FC<SvdInspectorPaneProps> = ({
  peripheral,
  register,
  address,
  resetValue,
  hit,
  chips = [],
  peripherals = [],
  onSelectRegister,
  onSelectChip,
  onMountSvd,
}) => {
  const reg = hit?.register ?? null;
  const activePeriphName = hit?.peripheral || peripheral;
  const currentPeriph = peripherals.find(
    (p) => p.name.toUpperCase() === activePeriphName.toUpperCase()
  );
  const siblingRegisters =
    hit?.siblingRegisters && hit.siblingRegisters.length > 0
      ? hit.siblingRegisters
      : currentPeriph?.registerNames ?? [];

  return (
    <div className="emde-prop-group emde-svd-inspector" data-testid="emde-svd-inspector">
      {chips.length > 0 && (
        <div className="emde-prop-section no-top">
          <div className="emde-prop-section-title">芯片</div>
          <div className="emde-svd-chip-bar">
            {chips.length > 1 && onSelectChip ? (
              <select
                className="emde-hex-ctrl-select"
                value={chips.find((c) => c.isActive)?.id ?? chips[0].id}
                onChange={(e) => onSelectChip(e.target.value)}
              >
                {chips.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.chipName} ({c.peripheralCount} 外设)
                  </option>
                ))}
              </select>
            ) : (
              <div className="emde-prop-kv-card">
                <div className="emde-prop-kv-row">
                  <span className="emde-prop-kv-key">
                    <Cpu size={12.5} />
                  </span>
                  <span className="emde-prop-kv-val">
                    {chips[0].chipName} · {chips[0].peripheralCount} 外设 / {chips[0].registerCount} 寄存器
                  </span>
                </div>
              </div>
            )}
            {onMountSvd && (
              <button type="button" className="emde-hex-action-btn" onClick={onMountSvd}>
                <FolderOpen size={12.5} />
                <span>挂载 .svd</span>
              </button>
            )}
          </div>
        </div>
      )}

      <div className={`emde-prop-section${chips.length === 0 ? " no-top" : ""}`}>
        <div className="emde-prop-section-title">寄存器</div>
        <div className="emde-prop-kv-card">
          <div className="emde-prop-kv-row">
            <span className="emde-prop-kv-key">名称</span>
            <span className="emde-prop-kv-val">
              {hit ? `${hit.peripheral}->${hit.register.name}` : `${peripheral}${register ? `->${register}` : ""}`}
            </span>
          </div>
          {(hit?.addressHex || address) && (
            <div className="emde-prop-kv-row">
              <span className="emde-prop-kv-key">地址</span>
              <span className="emde-prop-kv-val">{hit?.addressHex ?? address}</span>
            </div>
          )}
          {(hit?.resetHex || resetValue) && (
            <div className="emde-prop-kv-row">
              <span className="emde-prop-kv-key">复位</span>
              <span className="emde-prop-kv-val">{hit?.resetHex ?? resetValue}</span>
            </div>
          )}
          {reg && (
            <div className="emde-prop-kv-row">
              <span className="emde-prop-kv-key">位宽</span>
              <span className="emde-prop-kv-val">
                {reg.sizeBits}-bit · {formatAccessBadge(reg.access)}
              </span>
            </div>
          )}
        </div>
        {reg?.description && <div className="emde-svd-desc">{reg.description}</div>}
      </div>

      {siblingRegisters.length > 1 && onSelectRegister && (
        <div className="emde-prop-section">
          <div className="emde-prop-section-title">{activePeriphName}</div>
          <div className="emde-svd-reg-pills">
            {siblingRegisters.map((rname) => {
              const isCur = reg?.name.toUpperCase() === rname.toUpperCase();
              return (
                <button
                  key={rname}
                  type="button"
                  className={`emde-hexdiff-btn${isCur ? " is-active" : ""}`}
                  onClick={() => onSelectRegister(`${activePeriphName}->${rname}`)}
                >
                  {rname}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {reg && reg.fields.length > 0 && (
        <div className="emde-prop-section">
          <div className="emde-prop-section-title">位域 ({reg.fields.length})</div>
          <div className="emde-svd-field-list">
            {reg.fields.map((f) => {
              const range =
                f.bitWidth === 1
                  ? `[${f.bitOffset}]`
                  : `[${f.bitOffset + f.bitWidth - 1}:${f.bitOffset}]`;
              return (
                <div key={`${f.name}-${f.bitOffset}`} className="emde-svd-field-card">
                  <div className="emde-svd-field-head">
                    <span className="emde-svd-field-name">{f.name}</span>
                    <span className="emde-hex-stat">{range}</span>
                  </div>
                  {f.description && <div className="emde-svd-field-desc">{f.description}</div>}
                  {f.enumeratedValues.length > 0 && (
                    <div className="emde-svd-enum-list">
                      {f.enumeratedValues.map((ev) => (
                        <div key={ev.value} className="emde-svd-enum-row">
                          <span className="emde-svd-enum-val">{ev.value}</span>
                          <span className="emde-svd-enum-name">{ev.name}</span>
                          {ev.description && (
                            <span className="emde-svd-enum-desc">{ev.description}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
