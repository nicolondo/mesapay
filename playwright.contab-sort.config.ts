import { defineConfig, devices } from "@playwright/test";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3330";
if (!["127.0.0.1", "localhost"].includes(database.hostname) || database.pathname !== "/mesapay_contaborden_validation") {
  throw new Error("Contab-sort e2e require DATABASE_URL mesapay_contaborden_validation on localhost");
}
process.env.PLAYWRIGHT_BASE_URL = baseURL;

export default defineConfig({
  testDir: "./e2e",
  testMatch: ["contab-table-sort.spec.ts"],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: "list",
  use: { baseURL, locale: "es-CO", screenshot: "on", trace: "retain-on-failure" },
  projects: [
    { name: "mobile", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } },
  ],
  webServer: {
    command: "npx next dev -H 127.0.0.1 -p 3330",
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      ...process.env,
      DATABASE_URL: process.env.DATABASE_URL!,
      AUTH_SECRET: "contab-sort-e2e-validation-not-for-deployment",
      APP_PUBLIC_BASE_URL: baseURL,
      KUSHKI_MODE: "mock",
      NODE_OPTIONS: "--no-experimental-webstorage",
    },
  },
});