/**
 * Control del borrador y de los artefactos publicados.
 *
 *  - Mientras el estudio esté en verificación: `noindex`, fuera del
 *    sitemap, sin enlaces desde el landing y con el PDF marcado y
 *    excluido de los buscadores por cabecera.
 *  - Cuando se marque verificado, lo contrario: enlaces visibles, sin
 *    `noindex`, dentro del sitemap y sin marca en el PDF.
 *  - El PDF se regenera byte a byte desde los mismos CSV: si alguien
 *    cambia un dato y no lo regenera, esto falla.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ESTUDIO } from "./index";

const ROOT = join(import.meta.dirname ?? __dirname, "../../..");
const leer = (p: string) => readFileSync(join(ROOT, p), "utf8");

const PDF = "public/comparativa/MESAPAY-estudio-competencia-2026-12.pdf";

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

  it("el PDF lleva la marca de borrador exactamente cuando toca", () => {
    const pdf = readFileSync(join(ROOT, PDF));
    // El texto va comprimido en los flujos del PDF; la marca se comprueba
    // sobre el texto extraído, que es lo que lee una persona.
    const texto = execFileSync("pdftotext", [join(ROOT, PDF), "-"], { encoding: "utf8" });
    expect(pdf.length).toBeGreaterThan(10_000);
    if (ESTUDIO.verificado) {
      expect(texto).not.toContain("BORRADOR");
    } else {
      expect(texto).toContain("BORRADOR");
    }
  });
});

describe("artefactos al día", () => {
  it("estudio.json corresponde a los CSV de fuentes", () => {
    const out = execFileSync("node", ["scripts/build-competencia.mjs", "--check"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(out).toContain("estudio.json al día");
  });

  it("el PDF publicado es el que generan esos mismos datos", () => {
    // Se regenera a un archivo aparte y se comparan los bytes: el PDF es
    // reproducible (fechas fijadas desde la fecha de corte), así que una
    // diferencia significa que el publicado quedó viejo.
    const tmp = join(ROOT, ".competencia-check.pdf");
    execFileSync("node", ["scripts/build-competencia-pdf.mjs", "--out", tmp], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const publicado = readFileSync(join(ROOT, PDF));
    const recien = readFileSync(tmp);
    execFileSync("rm", ["-f", tmp]);
    expect(
      recien.equals(publicado),
      "el PDF de public/comparativa quedó desfasado: corre `node scripts/build-competencia-pdf.mjs`",
    ).toBe(true);
  });
});
