import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig(({ mode }) => ({
  // Unit tests cover pure modules in Node. The Workers runtime has `vitest.workers.config.ts`.
  plugins: mode === "test" ? [] : [cloudflare()],
  staged: { "*": "vp check --fix" },
  fmt: { ignorePatterns: [".cloudflare/**"] },
  lint: {
    ignorePatterns: [".cloudflare/**"],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
    options: { typeAware: true, typeCheck: true },
  },
  test: { include: ["src/**/*.test.ts"] },
}));
