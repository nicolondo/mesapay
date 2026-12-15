import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "dialogos-evidence.spec.ts",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3300",
    locale: "es-CO",
  },
  projects: [{ name: "evidence", use: { browserName: "chromium" } }],
});