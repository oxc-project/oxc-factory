import { voidPlugin } from "void";
import { defineConfig } from "vite-plus";

export default defineConfig(({ mode }) => ({
  // Unit tests cover the pure modules and run in Node; the Workers runtime is for dev and build.
  plugins: mode === "test" ? [] : [voidPlugin()],
  test: {
    include: ["src/**/*.test.ts"],
    forceRerunTriggers: [
      "**/package.json",
      "**/{vitest,vite,void}.config.*",
      "**/pnpm-lock.yaml",
      "**/pnpm-workspace.yaml",
      "**/tsconfig*.json",
    ],
  },
}));
