import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Strips redundant legacy `.woff` and `.ttf` `@font-face` entries from `katex.min.css`,
 * keeping only compact `.woff2` (inlined as `data:font/woff2;base64,...`) so exported
 * single-file `.html` documents render crisp KaTeX math 100% offline with zero external
 * requests and ~1.1 MB smaller CSS size.
 */
function keepOnlyWoff2KatexFonts(): Plugin {
  return {
    name: "emde-katex-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!id.replace(/\\/g, "/").endsWith("katex/dist/katex.min.css")) {
        return null;
      }
      const trimmed = code
        .replace(/,url\([^)]*\.woff\) format\(["']woff["']\)/g, "")
        .replace(/,url\([^)]*\.ttf\) format\(["']truetype["']\)/g, "");
      return { code: trimmed, map: null };
    },
  };
}

export default defineConfig({
  publicDir: false,
  plugins: [keepOnlyWoff2KatexFonts(), react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: path.resolve(__dirname, "crates/emde-core/assets"),
    emptyOutDir: true,
    cssCodeSplit: false,
    sourcemap: false,
    minify: "esbuild",
    lib: {
      entry: path.resolve(__dirname, "packages/viewer/src/main.tsx"),
      name: "EmdeOfflineViewer",
      formats: ["iife"],
      fileName: () => "viewer.bundle.js",
    },
    rollupOptions: {
      output: {
        assetFileNames: (assetInfo) => {
          if (assetInfo.name?.endsWith(".css")) return "viewer.bundle.css";
          return "assets/[name][extname]";
        },
      },
    },
  },
});
