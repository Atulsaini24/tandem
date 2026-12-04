import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end: the production build, served the way it's deployed (one Node server serving
 * the web app and sync on the same origin), driven by real browsers.
 *   pnpm build && pnpm e2e
 * Locally set PW_CHANNEL=chrome to use the installed Chrome instead of a downloaded one.
 */
const port = 8899;
export default defineConfig({
  testDir: "tests",
  globalSetup: "./fake-ai.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1, // one shared server; several people per test already
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: `http://localhost:${port}`,
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
    ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}),
  },
  webServer: {
    command: "node ../server/dist/main.js",
    // The hosted AI points at a fake provider (fake-ai.ts), so "AI without Ollama" is tested.
    env: { PORT: String(port), STATIC_DIR: "../web/dist", GC_INTERVAL_MS: "0", DATABASE_URL: "", REDIS_URL: "", AI_API_KEY: "test-key", AI_BASE_URL: "http://127.0.0.1:8898/v1", AI_MODEL: "fake-model" },
    url: `http://localhost:${port}/health`,
    reuseExistingServer: !process.env.CI,
  },
});
