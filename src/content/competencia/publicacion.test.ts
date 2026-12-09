/**
 * Control del borrador y de los artefactos publicados.
 *
 *  - Mientras el estudio esté en verificación: `noindex`, fuera del
 *    sitemap, sin enlaces desde el landing y con el PDF marcado y
 *    excluido de los buscadores por cabecera.
 *  - Cuando se marque verificado, lo contrario: enlaces visibles, sin
 *    `noindex`, dentro del sitemap y sin marca en el PDF.
 *  - El PDF publicado corresponde al JSON publicado: se comparan los
 *    hashes del manifiesto que escribe el generador.
 *
 * Esta suite no abre un navegador ni llama a `pdftotext`: ninguno de los
 * dos existe en CI ni en el VPS, y el despliegue corre `npm test` antes
 * del build. Regenerar el PDF y leer su texto es trabajo de
 * `npm run competencia:artefactos`, que sí los necesita.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ESTUDIO } from "./index";
import MANIFIESTO from "./artefactos.json";

const ROOT = join(import.meta.dirname ?? __dirname, "../../..");
const leer = (p: string) => readFileSync(join(ROOT, p), "utf8");

const PDF = "public/comparativa/MESAPAY-estudio-competencia-2026-12.pdf";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("control del borrador", () => {
  it("la página se marca noindex mientras no esté verificado", () => {
    const page = leer("src/app/comparativa/page.tsx");
    expect(page).toContain("ESTUDIO.verificado");
    expect(page).toMatch(/index:\s*false/);
  });

  it("el sitemap sólo lista el estudio cuando está verificado", () => {
    expect(leer("src/app/sitemap.ts")).toContain("ESTUDIO.verificado");
  });

  it("el landing no anuncia el estudio mientras sea borrador", () => {
    // Enlazarlo desde la cabecera y el pie sería invitar a leer cifras que
    // todavía pueden cambiar. La URL directa sigue funcionando.
    expect(leer("src/components/landing/SiteHeader.tsx")).toContain("ESTUDIO.verificado");
    expect(leer("src/components/landing/SiteFooter.tsx")).toContain("ESTUDIO.verificado");
  });

  it("el PDF del borrador se sirve con X-Robots-Tag: noindex", () => {
    const config = leer("next.config.ts");
    expect(config).toContain("X-Robots-Tag");
    expect(config).toContain("estudioCompetencia.verificado");
  });

  it("el manifiesto registra si el PDF salió marcado", () => {
    // La marca impresa la comprueba `npm run competencia:artefactos` sobre
    // el texto extraído. Acá basta con que el artefacto publicado se haya
    // generado en el mismo estado en que está el estudio.
    expect(MANIFIESTO.verificado).toBe(ESTUDIO.verificado);
  });
});

describe("artefactos al día", () => {
  // El manifiesto lo escribe `scripts/build-competencia-pdf.mjs` cada vez
  // que publica el PDF. Comparar hashes cuesta milisegundos y no necesita
  // Chromium: si alguien cambia un dato y no regenera el documento, el
  // hash del JSON deja de cuadrar y esta suite se pone roja.
  it("el manifiesto describe el estudio.json publicado", () => {
    expect(
      MANIFIESTO.estudio.sha256,
      "estudio.json cambió sin regenerar el PDF: corre `node scripts/build-competencia-pdf.mjs`",
    ).toBe(sha(readFileSync(join(ROOT, MANIFIESTO.estudio.ruta))));
  });

  it("el manifiesto describe el PDF publicado", () => {
    const pdf = readFileSync(join(ROOT, PDF));
    expect(MANIFIESTO.pdf.ruta).toBe(PDF);
    expect(pdf.length).toBeGreaterThan(10_000);
    expect(
      MANIFIESTO.pdf.sha256,
      "el PDF de public/comparativa no es el que registró el generador",
    ).toBe(sha(pdf));
    expect(MANIFIESTO.pdf.bytes).toBe(pdf.length);
  });

  it("el manifiesto cuenta páginas, enlaces y destinos", () => {
    expect(MANIFIESTO.pdf.paginas).toBeGreaterThan(20);
    expect(MANIFIESTO.pdf.enlacesWeb).toBeGreaterThan(0);
    // Cada enlace interno necesita un destino: al unir portada y cuerpo se
    // perdían los 556 del documento anterior.
    expect(MANIFIESTO.pdf.enlacesInternos).toBeGreaterThan(0);
    expect(MANIFIESTO.pdf.destinos).toBeGreaterThan(0);
    expect(MANIFIESTO.fechaCorte).toBe(ESTUDIO.fechaCorte);
  });
});
