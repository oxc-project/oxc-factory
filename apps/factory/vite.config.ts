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
  },
}));
