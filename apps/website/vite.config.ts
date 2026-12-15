import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { voidPlugin } from "void";
import { defineConfig } from "vite-plus";

export default defineConfig(({ mode }) => ({
  // Unit tests cover the pure modules and run in Node; the Workers runtime is for dev and build.
  plugins:
    mode === "test"
      ? []
      : [
          // Void's Cloudflare adapter; must come before tanstackStart().
          voidPlugin(),
          // Must come before react().
          tanstackStart(),
          react(),
        ],
  lint: {
    options: { typeAware: true, typeCheck: true },
  },
  test: {
    include: ["src/**/*.test.ts"],
    // With `--changed` (`test:changed`, a fix round's gate), a change to a file no test imports
    // reruns the whole group.
    forceRerunTriggers: [
      "**/package.json",
      "**/{vitest,vite,void}.config.*",
      "**/pnpm-lock.yaml",
      "**/pnpm-workspace.yaml",
      "**/tsconfig*.json",
    ],
  },
}));
