import { defineConfig, devices } from "@playwright/test";

// e2e de Contabilidad → Gastos (ítems, retenciones, cuenta con IA, orden de
// la lista y exportaciones) contra una build local, por https con el proxy
// de e2e/support/https-proxy.mjs: WebKit (Safari) no manda las cookies
// `Secure` de `next start` por http. Sin puertos ni bases fijas: todo sale
// del entorno.
//
//   DATABASE_URL=postgresql://…/mesapay_<algo>_validation \
//   E2E_APP_PORT=<libre> E2E_HTTPS_PORT=<libre> npx playwright test -c playwright.expenses.config.ts
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Expenses e2e require DATABASE_URL with mesapay_*test|validation on localhost");
}
const appPort = process.env.E2E_APP_PORT;
const httpsPort = process.env.E2E_HTTPS_PORT;
if (!appPort || !httpsPort) throw new Error("Expenses e2e require E2E_APP_PORT and E2E_HTTPS_PORT");
const appURL = `http://localhost:${appPort}`;
const baseURL = `https://localhost:${httpsPort}`;
process.env.PLAYWRIGHT_BASE_URL = baseURL;

const https = { baseURL, ignoreHTTPSErrors: true };

export default defineConfig({
  testDir: "./e2e",
  testMatch: [
    "expense-items.spec.ts",
    "expense-retention-selection.spec.ts",
    "expense-supplier-account-ai.spec.ts",
    "contab-table-sort.spec.ts",
    "contab-export.spec.ts",
  ],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: "list",
  use: { locale: "es-CO", screenshot: "only-on-failure", trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, ...https } },
    { name: "tablet", use: { ...devices["Desktop Chrome"], viewport: { width: 820, height: 1180 }, ...https } },
    { name: "mobile", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, ...https } },
    { name: "webkit-mobile", use: { ...devices["iPhone 13"], viewport: { width: 390, height: 844 }, ...https } },
    { name: "webkit-desktop", use: { ...devices["Desktop Safari"], viewport: { width: 1280, height: 800 }, ...https } },
  ],
  webServer: [
    {
      command: `npx next start -H 127.0.0.1 -p ${appPort}`,
      url: `${appURL}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL!,
        AUTH_SECRET: "expenses-e2e-validation-not-for-deployment",
        APP_PUBLIC_BASE_URL: baseURL,
        KUSHKI_MODE: "mock",
        NODE_OPTIONS: "--no-experimental-webstorage",
      },
    },
    {
      command: "node e2e/support/https-proxy.mjs",
      url: `${baseURL}/api/health`,
      ignoreHTTPSErrors: true,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { E2E_HTTPS_PORT: httpsPort, E2E_UPSTREAM_PORT: appPort },
    },
  ],
});
