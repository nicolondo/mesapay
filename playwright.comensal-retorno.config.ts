import { defineConfig, devices } from "@playwright/test";

/**
 * e2e del retorno del comensal tras iniciar sesión, la autoidentificación y
 * el buscador de la carta. Corre `next start` (ya compilado) detrás de un
 * proxy https local: así WebKit envía las cookies `Secure` como en producción.
 *
 *   DATABASE_URL=postgresql://…@127.0.0.1:5545/<base_de_validación> \
 *   npx playwright test -c playwright.comensal-retorno.config.ts
 *
 * La base debe ser local y desechable: la spec borra pedidos de prueba,
 * sesiones y contadores de límite. Nunca la demo compartida `mesapay`.
 */
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const dbName = database.pathname.replace(/^\//, "");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !dbName || dbName === "mesapay") {
  throw new Error("DATABASE_URL debe ser una base local desechable (no la demo `mesapay`)");
}

const appPort = Number(process.env.E2E_APP_PORT ?? 3300);
const httpsPort = Number(process.env.E2E_HTTPS_PORT ?? 3453);
const baseURL = `https://localhost:${httpsPort}`;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "comensal-retorno.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  reporter: [["list"], ["json", { outputFile: process.env.PW_JSON ?? "test-results/comensal-retorno.json" }]],
  use: {
    baseURL,
    locale: "es-CO",
    ignoreHTTPSErrors: true,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit-mobile", use: { ...devices["iPhone 13"] } },
  ],
  webServer: [
    {
      command: `npx next start -p ${appPort}`,
      url: `http://127.0.0.1:${appPort}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        DATABASE_URL: database.toString(),
        AUTH_SECRET: process.env.AUTH_SECRET ?? "retorno-e2e-secret-at-least-32-characters",
        NEXTAUTH_URL: baseURL,
      },
    },
    {
      command: "node e2e/support/https-proxy.mjs",
      url: `${baseURL}/api/health`,
      ignoreHTTPSErrors: true,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { E2E_HTTPS_PORT: String(httpsPort), E2E_UPSTREAM_PORT: String(appPort) },
    },
  ],
});
