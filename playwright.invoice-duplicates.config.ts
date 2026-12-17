import { defineConfig, devices } from "@playwright/test";

// e2e de Compras → factura con IA: líneas «por decidir» frente a insumos
// parecidos (queja de insumos duplicados). Build local por https con el proxy
// de e2e/support/https-proxy.mjs (WebKit no manda cookies `Secure` por http).
// Sin puertos ni bases fijas; la IA NUNCA es la real (sin API key, y la ruta
// de recomendación se simula en el navegador cuando la prueba la necesita).
//
//   DATABASE_URL=postgresql://…/mesapay_<algo>_validation \
//   E2E_APP_PORT=<libre> E2E_HTTPS_PORT=<libre> [INVOICE_DUP_SHOTS_DIR=…] \
//   npx playwright test -c playwright.invoice-duplicates.config.ts
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Invoice duplicates e2e require DATABASE_URL with mesapay_*test|validation on localhost");
}
const appPort = process.env.E2E_APP_PORT;
const httpsPort = process.env.E2E_HTTPS_PORT;
if (!appPort || !httpsPort) throw new Error("Invoice duplicates e2e require E2E_APP_PORT and E2E_HTTPS_PORT");
const appURL = `http://localhost:${appPort}`;
const baseURL = `https://localhost:${httpsPort}`;
process.env.PLAYWRIGHT_BASE_URL = baseURL;

const https = { baseURL, ignoreHTTPSErrors: true };

export default defineConfig({
  testDir: "./e2e",
  testMatch: ["purchase-invoice-duplicates.spec.ts"],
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
        AUTH_SECRET: "invoice-duplicates-e2e-validation-not-for-deployment",
        APP_PUBLIC_BASE_URL: baseURL,
        KUSHKI_MODE: "mock",
        // Nunca una llamada real a Anthropic desde esta prueba.
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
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
