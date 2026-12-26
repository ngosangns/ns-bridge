import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// One `pnpm test` runs every suite. Each vendor family keeps its own setup file
// (they isolate HOME-relative caches differently), and each project folds its
// vendor core together with the Harness adapter built on it.
const cli = "packages/cli";

export default defineConfig({
  test: {
    // Streams record usage under ~/.ns-bridge/usage by default. Tests must not touch it.
    env: { NS_BRIDGE_USAGE: "0" },
    coverage: {
      provider: "v8",
      include: ["packages/cli/src/**/*.ts"],
      // Host registration and process entrypoints need a real Pi/OMP/DSH/OpenCode
      // host or spawn a child CLI; their logic lives in the tested modules below.
      exclude: [
        "packages/cli/src/main.ts",
        "packages/cli/src/refresh-entry.ts",
        "packages/cli/src/refresh.ts",
        "packages/cli/src/self.ts",
        "packages/cli/src/host-entry/**",
        "packages/cli/src/adapters/omp/index.ts",
        "packages/cli/src/adapters/opencode/index.ts",
        "packages/cli/src/adapters/dsh/*/index.ts",
        "packages/cli/src/adapters/pi/extension.ts",
        "packages/cli/src/adapters/pi/*/provider.ts",
        "packages/cli/src/adapters/pi/*/api-mode.ts",
        "packages/cli/src/adapters/pi/*/message.ts",
      ],
      reporter: ["text-summary", "text"],
      thresholds: {
        lines: 90,
        branches: 80,
        functions: 85,
      },
    },
    projects: [
      {
        test: {
          name: "bridge",
          include: [
            `${cli}/test/bridge/**/*.test.ts`,
            `${cli}/test/adapters/dsh/plugin-contract.test.ts`,
            `${cli}/test/adapters/dsh/update.test.ts`,
          ],
        },
      },
      {
        test: {
          name: "util",
          include: [`${cli}/test/util/**/*.test.ts`],
        },
      },
      {
        test: {
          name: "kiro",
          include: [`${cli}/test/{vendors,adapters/dsh}/kiro/**/*.test.ts`],
          setupFiles: [`./${cli}/test/vendors/kiro/setup.ts`],
          // The first cl100k_base rank load builds the BPE table and can
          // exceed the default 5s timeout while other files load it too.
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: "devin",
          include: [`${cli}/test/{vendors,adapters/dsh}/devin/**/*.test.ts`],
          setupFiles: [`./${cli}/test/vendors/devin/setup.ts`],
        },
      },
      {
        test: {
          name: "grok",
          include: [`${cli}/test/{vendors,adapters/dsh}/grok/**/*.test.ts`],
        },
      },
      {
        test: {
          name: "arnict",
          include: [`${cli}/test/{vendors,adapters/dsh}/arnict/**/*.test.ts`],
        },
      },
      {
        test: {
          name: "qoder",
          include: [`${cli}/test/{vendors,adapters/dsh}/qoder/**/*.test.ts`],
        },
      },
      {
        test: {
          name: "pi",
          include: [`${cli}/test/adapters/pi/**/*.test.ts`],
          exclude: process.env.NS_PI_LIVE === "1" ? [] : [`${cli}/test/adapters/pi/live/**`],
          setupFiles: [`./${cli}/test/adapters/pi/setup.ts`],
          testTimeout: process.env.NS_PI_LIVE === "1" ? 120_000 : 30_000,
          hookTimeout: process.env.NS_PI_LIVE === "1" ? 120_000 : 30_000,
        },
      },
      {
        resolve: {
          alias: {
            // The OMP host bundle keeps @oh-my-pi/* external (OMP serves them at runtime).
            "@oh-my-pi/pi-ai": fileURLToPath(
              new URL(`./${cli}/test/adapters/omp/fixtures/omp-pi-ai-stub.ts`, import.meta.url),
            ),
          },
        },
        test: {
          name: "omp",
          include: [`${cli}/test/adapters/omp/**/*.test.ts`],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: "opencode",
          include: [`${cli}/test/adapters/opencode/**/*.test.ts`],
          // Importing the adapter pulls every bundled backend into the module graph.
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: "cli",
          include: [`${cli}/test/*.test.ts`],
          // serve.test.ts imports src/adapters/local/backends.js, which pulls every bundled
          // backend into the module graph. That first import measured 4057ms
          // under load, just inside the default 5s budget.
          testTimeout: 20_000,
        },
      },
    ],
  },
});
