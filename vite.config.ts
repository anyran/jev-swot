import { defineConfig } from "vitest/config";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { copyFile } from "node:fs/promises";
import { copyThirdPartyLicenses } from "./scripts/copy-third-party-licenses.mjs";

export default defineConfig({
  plugins: [react(), {
    name: "release-legal-documents",
    apply: "build",
    async closeBundle() {
      // MV3 content scripts are classic scripts. Bundle shared helpers inline
      // in a dedicated IIFE build instead of wrapping a potentially ESM chunk.
      await build({
        configFile: false,
        publicDir: false,
        build: {
          outDir: "dist", emptyOutDir: false,
          lib: { entry: resolve(import.meta.dirname, "src/content/index.ts"), name: "JevContent", formats: ["iife"], fileName: () => "assets/content.js" },
          rollupOptions: { output: { codeSplitting: false } },
          sourcemap: false
        }
      });
      await Promise.all([
        copyFile(resolve(import.meta.dirname, "LICENSE"), resolve(import.meta.dirname, "dist/LICENSE")),
        copyFile(resolve(import.meta.dirname, "THIRD_PARTY_NOTICES.md"), resolve(import.meta.dirname, "dist/THIRD_PARTY_NOTICES.md")),
        copyFile(resolve(import.meta.dirname, "docs/PRIVACY.md"), resolve(import.meta.dirname, "dist/PRIVACY.md")),
        copyThirdPartyLicenses()
      ]);
    }
  }],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        background: resolve(import.meta.dirname, "src/background/index.ts"),
        offscreen: resolve(import.meta.dirname, "offscreen.html"),
        options: resolve(import.meta.dirname, "options.html")
      },
      output: {
        entryFileNames: "assets/[name].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]"
      }
    },
    sourcemap: false
  },
  worker: { format: "es" },
  test: { environment: "jsdom", include: ["src/**/*.test.ts"] }
});
