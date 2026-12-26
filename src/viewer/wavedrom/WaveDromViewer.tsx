import React, { useEffect, useMemo, useRef } from "react";
import { AlertTriangle } from "lucide-react";
import {
  mountInteractiveWaveDrom,
  renderWaveDromDiagram,
} from "./renderWaveDrom";

export interface WaveDromViewerProps {
  code: string;
}

export const WaveDromViewer: React.FC<WaveDromViewerProps> = ({ code }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);

  const rendered = useMemo(() => {
    try {
      return { diagram: renderWaveDromDiagram(code), error: null };
    } catch (err) {
      return {
        diagram: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [code]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || !rendered.diagram) return;
    return mountInteractiveWaveDrom(el, rendered.diagram);
  }, [rendered]);

  if (rendered.error || !rendered.diagram) {
    return (
      <div className="emde-hex-warnings" data-testid="emde-wavedrom-error">
        <div className="emde-hex-warn-item">
          <AlertTriangle size={13} />
          <span>WaveDrom 解析错误：{rendered.error}</span>
        </div>
      </div>
    );
  }

  return <div ref={hostRef} className="emde-wavedrom-plugin-host" />;
};
