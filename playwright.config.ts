import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 45_000,
  expect: {
    timeout: 8_000,
  },
  fullyParallel: false,
  retries: 0,
  use: {
    baseURL: "http://127.0.0.1:1422",
    headless: true,
    viewport: { width: 1440, height: 900 },
  },
  globalSetup: "./tests/e2e/server.ts",

});
