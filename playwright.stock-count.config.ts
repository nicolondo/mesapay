import { defineConfig, devices } from "@playwright/test";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3393";
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/mesapay_.*validation$/.test(database.pathname)) {
  throw new Error("Stock-count e2e require DATABASE_URL with mesapay_*validation on localhost");
}
process.env.PLAYWRIGHT_BASE_URL = baseURL;
const appPort = new URL(baseURL).port || "3393";
// WebKit (Safari) no manda las cookies `Secure` de `next start` por http: con
// E2E_HTTPS_PORT se suma el celular WebKit detrás del proxy https local.
const httpsPort = process.env.E2E_HTTPS_PORT;
const httpsURL = httpsPort ? `https://localhost:${httpsPort}` : null;

export default defineConfig({
  testDir: "./e2e",
  testMatch: [
    "stock-count-workflow.spec.ts",
    "stock-count-definitive.spec.ts",
    "inventory-count-compact.spec.ts",
    "stock-count-uncounted-warn.spec.ts",
    "inventory-count-parts.spec.ts",
    // Movimientos de un insumo desde Insumos (usa el mismo libro de inventario).
    "insumos-movements.spec.ts",
  ],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: "list",
  use: { baseURL, locale: "es-CO", screenshot: "only-on-failure", trace: "retain-on-failure" },
  projects: [
    { name: "mobile", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } },
    ...(httpsURL ? [{
      name: "webkit-mobile",
      use: { ...devices["iPhone 13"], viewport: { width: 390, height: 844 }, baseURL: httpsURL, ignoreHTTPSErrors: true },
    }] : []),
  ],
  webServer: [
    {
      command: `npx next start -H 127.0.0.1 -p ${appPort}`,
      url: `${baseURL}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL!,
        AUTH_SECRET: "stock-count-e2e-validation-not-for-deployment",
        APP_PUBLIC_BASE_URL: baseURL,
        KUSHKI_MODE: "mock",
        NODE_OPTIONS: "--no-experimental-webstorage",
      },
    },
    ...(httpsURL ? [{
      command: "node e2e/support/https-proxy.mjs",
      url: `${httpsURL}/api/health`,
      ignoreHTTPSErrors: true,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { E2E_HTTPS_PORT: httpsPort!, E2E_UPSTREAM_PORT: appPort },
    }] : []),
  ],
});
