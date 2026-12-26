// @vitest-environment jsdom
import React from "react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import {
  clearRecoveryDrafts,
  readRecoveryDrafts,
  syncRecoveryDraftsForScope,
} from "@/services/draftRecovery";
import { HexInspectorPane } from "@/layout/inspector/HexInspectorPane";
import { SvdInspectorPane } from "@/layout/inspector/SvdInspectorPane";
import type { OpenTab, SvdLookupHit } from "@/types/emde";

describe("Batch 4 P1 & P2 performance invariants", () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("P2-3: draftRecovery omits redundant savedContent from localStorage while reading legacy entries", () => {
    const tabs: OpenTab[] = [
      {
        id: "docs/motor.md",
        relPath: "docs/motor.md",
        name: "motor.md",
        content: "# Updated motor spec",
        savedContent: "# Very long original disk content that should not be duplicated",
        dirty: true,
      },
    ];

    syncRecoveryDraftsForScope(tabs, "D:/ws");
    const raw = localStorage.getItem("emde:drafts:v1") ?? "";
    expect(raw).not.toContain("savedContent");
    expect(raw).not.toContain("Very long original disk content");

    const parsed = readRecoveryDrafts();
    expect(parsed).toHaveLength(1);
    expect(parsed[0].content).toBe("# Updated motor spec");
    expect(parsed[0].savedContent).toBeUndefined();

    // Legacy record containing savedContent remains readable
    localStorage.setItem(
      "emde:drafts:v1",
      JSON.stringify([
        {
          id: "docs/legacy.md",
          relPath: "docs/legacy.md",
          name: "legacy.md",
          content: "new",
          savedContent: "old",
          workspaceRoot: "D:/ws",
          updatedAt: 1,
        },
      ])
    );
    expect(readRecoveryDrafts()[0].id).toBe("docs/legacy.md");
    clearRecoveryDrafts();
  });

  it("P1-H2: HexInspectorPane debounces structName text input while applying LE/BE immediately", async () => {
    vi.useFakeTimers();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const onPreview = vi.fn();

    try {
      await act(async () => {
        root.render(
          React.createElement(HexInspectorPane, {
            label: "pkt",
            byteLength: 8,
            onPreviewOverrides: onPreview,
          })
        );
      });

      // Clicking BE button applies immediately (0 ms delay)
      const beBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "BE"
      );
      expect(beBtn).toBeDefined();
      await act(async () => {
        beBtn!.click();
      });
      expect(onPreview).toHaveBeenCalledTimes(1);
      expect(onPreview).toHaveBeenLastCalledWith({ endian: "big" });

      // Typing into structName input is debounced by 250 ms
      const structInput = container.querySelector(
        'input[placeholder="输入结构体名"]'
      ) as HTMLInputElement;
      expect(structInput).not.toBeNull();
      const nativeValueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value"
      )!.set!;

      await act(async () => {
        nativeValueSetter.call(structInput, "Can");
        structInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(onPreview).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(150);
        nativeValueSetter.call(structInput, "CanFrame_t");
        structInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(onPreview).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(250);
      });
      expect(onPreview).toHaveBeenCalledTimes(2);
      expect(onPreview).toHaveBeenLastCalledWith({ endian: "big", structName: "CanFrame_t" });
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("P2-2: SvdInspectorPane renders sibling register pills from hit.siblingRegisters without full peripherals list", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const onSelectRegister = vi.fn();
    const hit: SvdLookupHit = {
      chipId: "stm32f407",
      chipName: "STM32F407",
      peripheral: "TIM1",
      peripheralBase: 0x40010000,
      addressHex: "0x40010044",
      resetHex: "0x00000000",
      siblingRegisters: ["CR1", "CR2", "BDTR"],
      register: {
        name: "BDTR",
        peripheral: "TIM1",
        description: "Break and dead-time register",
        addressOffset: 0x44,
        absoluteAddress: 0x40010044,
        sizeBits: 32,
        resetValue: 0,
        access: "readWrite",
        fields: [],
      },
    };

    try {
      await act(async () => {
        root.render(
          React.createElement(SvdInspectorPane, {
            peripheral: "TIM1",
            hit,
            peripherals: [],
            onSelectRegister,
          })
        );
      });

      const cr1Btn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "CR1"
      );
      expect(cr1Btn).toBeDefined();
      await act(async () => {
        cr1Btn!.click();
      });
      expect(onSelectRegister).toHaveBeenCalledWith("TIM1->CR1");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
