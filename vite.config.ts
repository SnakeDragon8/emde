import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const host = process.env.TAURI_DEV_HOST;

const MERMAID_ELK_DEAD_STUB = "\0emde-mermaid-elk-dead-stub";

export default defineConfig({
  plugins: [
    react(),
    {
      // `@mermaid-js/layout-elk@0.2.3` accidentally inlines a duplicate copy of `mermaid.core.mjs`'s
      // lazy diagram/KaTeX/dagre/cose-bilkent registry inside `mermaid-layout-elk.core/`.
      // The real `mermaid` package owns all diagram & layout loaders; ELK only invokes `render-*.mjs`.
      // Stubbing those unreachable duplicate dynamic imports removes ~4-5 MB of duplicated chunks.
      name: "emde-dedupe-mermaid-elk",
      enforce: "pre",
      resolveId(source, importer) {
        if (
          importer &&
          /[\\/]@mermaid-js[\\/]layout-elk[\\/]dist[\\/]chunks[\\/]mermaid-layout-elk\.core[\\/]/.test(
            importer
          ) &&
          /^\.\/(?!render-|chunk-|sizeCapture-).+\.mjs$/.test(source)
        ) {
          return MERMAID_ELK_DEAD_STUB;
        }
        return null;
      },
      load(id) {
        if (id === MERMAID_ELK_DEAD_STUB) {
          return "export const diagram = {}; export const render = () => {}; export default {};";
        }
        return null;
      },
    },
    {
      name: "emde-woff2",
      enforce: "pre",
      transform(css, id) {
        if (!id.endsWith(".css") || !/[\\/](?:@fontsource|katex)[\\/]/.test(id)) return;
        // Strip fallback URLs before Vite emits assets, only for faces with WOFF2.
        return css.replace(/src\s*:[^;}]*\.woff2[^;}]*/gi, src =>
          src.replace(/,\s*url\([^)]*\.(?:woff|ttf)["']?\)\s*format\([^)]+\)/gi, ""));
      },
    },
  ],
  clearScreen: false,
  optimizeDeps: { entries: ["index.html"] },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 720,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (id.includes("react-dom") || id.includes("/react/") || id.includes("\\react\\") || id.includes("lucide-react")) {
            return "vendor-react";
          }
          if (id.includes("prosemirror") || id.includes("markdown-it")) {
            return "vendor-editor";
          }
          if (id.includes("@codemirror/lang-cpp") || id.includes("@lezer/cpp")) return "vendor-cpp";
          if (
            id.includes("@codemirror/lang-") ||
            (id.includes("@lezer") &&
              !id.includes("@lezer/common") &&
              !id.includes("@lezer/highlight") &&
              !id.includes("@lezer/lr") &&
              !id.includes("@lezer/tree"))
          ) {
            return; // Let Rollup split optional parsers along their dynamic imports.
          }
          if (id.includes("@codemirror") || id.includes("\\codemirror\\") || id.includes("/codemirror/") || id.includes("@lezer")) {
            return "vendor-codemirror-core";
          }
          if (id.includes("katex") && !id.endsWith(".css")) {
            return "vendor-katex";
          }
          if (id.includes("@tauri-apps")) {
            return "vendor-tauri";
          }
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**", "**/target/**"],
    },
  },
});
