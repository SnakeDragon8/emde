import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveMacroBigInt, formatNumberRadices } from "@/viewer";

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");

function resolveLocalModule(fromFile: string, spec: string): string | null {
  let base: string | null = null;
  if (spec.startsWith("@/")) {
    base = path.join(SRC_ROOT, spec.slice(2));
  } else if (spec.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), spec);
  } else {
    return null;
  }

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  return null;
}

function extractValueImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  // Match `import ... from "..."` and `export ... from "..."` while skipping pure `import type` / `export type`
  const re = /^\s*(import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+["']([^"']+)["']/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    specs.push(m[2]);
  }
  return specs;
}

describe("Read-only viewer layer isolation (Phase 3.4 HTML export boundary)", () => {
  it("has zero transitive runtime imports of Tauri IPC, bridge, ProseMirror, or CodeMirror", () => {
    const entry = path.join(SRC_ROOT, "viewer", "index.ts");
    const visited = new Set<string>();
    const queue = [entry];
    const forbiddenHits: string[] = [];

    const FORBIDDEN_SPECS = [
      /^@tauri-apps\//,
      /^prosemirror-/,
      /^@codemirror\//,
      /^@lezer\//,
      /\/services\/bridge$/,
      /\/codeblock\/ctrlHoverPeek$/,
      /\/codeblock\/engineeringDashboard$/,
    ];

    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);

      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(SRC_ROOT, file).replace(/\\/g, "/");
      for (const spec of extractValueImportSpecifiers(content)) {
        if (FORBIDDEN_SPECS.some((rx) => rx.test(spec))) {
          forbiddenHits.push(`${rel} -> ${spec}`);
          continue;
        }
        const resolved = resolveLocalModule(file, spec);
        if (resolved) {
          const resolvedRel = path.relative(SRC_ROOT, resolved).replace(/\\/g, "/");
          if (
            resolvedRel === "services/bridge.ts" ||
            resolvedRel === "codeblock/ctrlHoverPeek.ts" ||
            resolvedRel === "codeblock/engineeringDashboard.ts"
          ) {
            forbiddenHits.push(`${rel} -> ${resolvedRel}`);
          } else {
            queue.push(resolved);
          }
        }
      }
    }

    expect(visited.size).toBeGreaterThanOrEqual(5);
    expect(forbiddenHits).toEqual([]);
  });

  it("preserves full 64-bit macro precision via hexValue before falling back to numericValue", () => {
    // 0x7FFFFFFFFFFFFFFF = 9223372036854775807 (loses low bits as IEEE-754 number -> 9223372036854776000)
    const maxI64 = resolveMacroBigInt({
      hexValue: "0x7FFFFFFFFFFFFFFF",
      numericValue: 9223372036854776000,
    });
    expect(maxI64).toBe(0x7fffffffffffffffn);
    expect(formatNumberRadices(maxI64!).decUnsigned).toBe("9223372036854775807");

    // Negative 64-bit hex emitted by Rust `macros.rs` (`-0x...`)
    const minI64 = resolveMacroBigInt({
      hexValue: "-0x8000000000000000",
      numericValue: -9223372036854776000,
    });
    expect(minI64).toBe(-0x8000000000000000n);

    // Fallback when hexValue is absent
    expect(resolveMacroBigInt({ hexValue: null, numericValue: 4096 })).toBe(4096n);
    expect(resolveMacroBigInt({ hexValue: null, numericValue: null })).toBeNull();
  });
});
