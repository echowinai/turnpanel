import { defineConfig } from "vitest/config";

// These suites launch the installed speech models. Concurrent Metal workers
// can stall each other's decodes past the quiet-answer latency assertion.
const localVoice = ["scripts/local-voice/*.test.ts", "apps/server/src/voice/service.test.ts"];

export default defineConfig({
  test: {
    pool: "forks",
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["{apps,packages}/*/src/**/*.test.ts", "scripts/**/*.test.ts", "images/**/*.test.ts"],
          exclude: ["apps/ui/**", "**/node_modules/**", ...localVoice],
        },
      },
      {
        test: {
          name: "local-voice",
          environment: "node",
          include: localVoice,
          fileParallelism: false,
        },
      },
      {
        // The web UI needs a DOM; its React component tests are .tsx. Its plain
        // .ts tests (the API and stream clients) run here too.
        extends: "./apps/ui/vite.config.ts",
        test: {
          name: "ui",
          environment: "jsdom",
          include: ["apps/ui/src/**/*.test.{ts,tsx}"],
          setupFiles: ["apps/ui/src/test-setup.ts"],
        },
      },
    ],
  },
});
