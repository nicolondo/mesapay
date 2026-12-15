import { defineConfig, devices } from "@playwright/test";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3394";
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/mesapay_.*validation$/.test(database.pathname)) {
  throw new Error("UI validation e2e require DATABASE_URL with mesapay_*validation on localhost");
}
process.env.PLAYWRIGHT_BASE_URL = baseURL;

export default defineConfig({
  testDir: "./e2e",
  testMatch: [
    "pnl-category-totals-layout.spec.ts",
    "navigation-search-recent.spec.ts",
  ],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: "list",
  use: { baseURL, locale: "es-CO", screenshot: "only-on-failure", trace: "retain-on-failure" },
  projects: [
    { name: "mobile", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } },
  ],
  webServer: {
    command: "npx next start -H 127.0.0.1 -p 3394",
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL!,
      AUTH_SECRET: "ui-validation-e2e-not-for-deployment",
      APP_PUBLIC_BASE_URL: baseURL,
      KUSHKI_MODE: "mock",
      NODE_OPTIONS: "--no-experimental-webstorage",
    },
  },
});