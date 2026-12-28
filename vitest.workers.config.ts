import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

/** Runs the real Worker in workerd, with GitHub, the model and the container faked. */
export default defineConfig({
  plugins: [cloudflareTest({ config: "test/cloudflare.config.ts" })],
  test: { include: ["test/**/*.test.ts"], testTimeout: 60_000 },
});
