import { defineConfig, devices } from "@playwright/test";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (
  !["127.0.0.1", "localhost"].includes(database.hostname) ||
  database.pathname !== "/mesapay_retorno_validation"
) {
  throw new Error("Requiere DATABASE_URL mesapay_retorno_validation en localhost");
}

export default defineConfig({
  testDir: "./e2e",
  testMatch: "comensal-retorno.spec.ts",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3300",
    locale: "es-CO",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit-mobile", use: { ...devices["iPhone 13"] } },
  ],
  webServer: {
    command: "npx next start -p 3300",
    url: "http://127.0.0.1:3300/api/health",
    reuseExistingServer: true,
    timeout: 120_000,
    env: {
      DATABASE_URL: database.toString(),
      AUTH_SECRET:
        process.env.AUTH_SECRET ?? "retorno-validation-secret-32-chars-min",
      NEXTAUTH_URL: "http://127.0.0.1:3300",
    },
  },
});