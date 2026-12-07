import { defineConfig } from "vite-plus";

// Opt-in workflow scenarios, separate from the factory's unit tests and Worker dev server.
export default defineConfig({
  test: {
    include: ["local/**/*.scenario.ts"],
    // The compact agent reporter hides console output for passing cases when redirected.
    reporters: ["default"],
    silent: false,
    restoreMocks: true,
    clearMocks: true,
    unstubGlobals: true,
  },
});
