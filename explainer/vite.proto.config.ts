import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The redesign prototype: proto.html into dist-proto/.
export default defineConfig({
  base: "./",
  plugins: [react()],
  build: { outDir: "dist-proto", assetsInlineLimit: 100000, cssCodeSplit: false, rollupOptions: { input: "proto.html" } },
});
