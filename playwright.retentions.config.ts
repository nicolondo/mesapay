import { defineConfig } from "@playwright/test";
import accounting from "./playwright.expenses.config";

// Mismos controles de base local, TLS y build que Contabilidad. Móvil
// siempre usa el iPhone con WebKit, incluidos los toques y las descargas.
export default defineConfig({
  ...accounting,
  testMatch: "practiced-retentions.spec.ts",
  projects: accounting.projects!.filter((p) => p.name === "desktop" || p.name === "webkit-mobile")
    .map((p) => ({ ...p, name: p.name === "webkit-mobile" ? "mobile" : p.name })),
});
