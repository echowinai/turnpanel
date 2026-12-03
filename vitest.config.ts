import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    pool: "forks",
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["{apps,packages}/*/src/**/*.test.ts", "scripts/**/*.test.ts", "images/**/*.test.ts"],
          exclude: ["apps/ui/**", "**/node_modules/**"],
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
