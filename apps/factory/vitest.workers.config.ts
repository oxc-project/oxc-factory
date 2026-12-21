import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

/**
 * The Workers-runtime test group: the production Worker runs in workerd, from the test-only
 * `src/workers-test/cloudflare.config.ts` (same Worker, export and binding names; the agent
 * Durable Objects without containers and fake secrets), so these tests catch wiring bugs the Node
 * unit tests in `vite.config.ts` cannot. `apps/factory`'s `test` script runs both groups.
 */
export default defineConfig({
  plugins: [cloudflareTest({ config: "src/workers-test/cloudflare.config.ts" })],
  test: {
    include: ["src/workers-test/**/*.test.ts"],
    // The first request into a freshly booted workerd takes several seconds to compile the Worker.
    testTimeout: 30_000,
    // These tests load the Worker through its entry, which `--changed` does not follow, so it
    // would leave out the tests that run a change. With `--changed` (`test:changed`, a fix round's
    // gate), any change but Markdown runs the whole group instead. Markdown is bundled into the
    // Worker now (`import.meta.glob` in `src/factory-skills.ts`), but no Workers test asserts the
    // text of a default skill: the Node group's `factory-skills.test.ts` checks every bundled
    // skill's rules, so a Markdown-only change still skips this group.
    forceRerunTriggers: ["**/!(*.md)"],
  },
});
