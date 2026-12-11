import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig(({ mode }) => ({
  // Unit tests cover the pure modules and run in Node; the Workers runtime is for dev and build.
  plugins: mode === "test" ? [] : [cloudflare()],
  lint: {
    options: { typeAware: true, typeCheck: true },
  },
  test: {
    include: ["src/**/*.test.ts"],
    // The Workers-runtime group: those tests need workerd, so they run in `vitest.workers.config.ts`.
    exclude: ["src/workers-test/**"],
    // With `--changed` (`test:changed`, a fix round's gate), a change to a file no test imports
    // reruns the whole group.
    forceRerunTriggers: [
      "**/package.json",
      "**/{vitest,vite}.config.*",
      "**/pnpm-lock.yaml",
      "**/pnpm-workspace.yaml",
      "**/tsconfig*.json",
    ],
  },
}));
