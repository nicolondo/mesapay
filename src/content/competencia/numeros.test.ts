/**
 * La convención de números de MESAPAY (miles con coma, decimales con punto,
 * `src/lib/format.ts`) vale también para el estudio.
 *
 * La única excepción son las citas literales: reproducen el formato de la
 * fuente, por ejemplo «Desde $139.900 /mes». Todo lo demás —montos,
 * porcentajes, conteos, la cuenta de cada ejemplo— se escribe a la manera
 * de la casa.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ESTUDIO } from "./index";

const ROOT = join(import.meta.dirname ?? __dirname, "../../..");
const PDF = join(ROOT, "public/comparativa/MESAPAY-estudio-competencia-2026-12.pdf");

/** 1.234 o 1.234.567: punto como separador de miles. */
const PUNTO_MILES = /(?<![\w.,])\d{1,3}(?:\.\d{3})+(?![\d.,])/g;
/** 0,7 % o 2,65: coma como separador decimal. */
const COMA_DECIMAL = /(?<![\w.,])\d+,\d{1,2}(?![\d.,])/g;

describe("la cuenta de cada ejemplo se lee con la convención de la casa", () => {
  const ejemplos = ESTUDIO.competidores.flatMap((c) =>
    Object.entries(c.costos)
      .filter(([, x]) => x.esEjemplo)
      .map(([perfil, x]) => ({ donde: `${c.nombre}/${perfil}`, costo: x })),
  );

  it("hay ejemplos y todos traen su cuenta legible", () => {
    expect(ejemplos.length).toBeGreaterThan(0);
    for (const { donde, costo } of ejemplos) {
      expect(costo.formulaLegible.trim().length, donde).toBeGreaterThan(0);
      if (costo.alternativa) {
        expect(costo.alternativa.formulaLegible.trim().length, `${donde} (variante)`).toBeGreaterThan(0);
      }
    }
  });

  it("ninguna cuenta legible usa punto de miles ni coma decimal", () => {
    const problemas: string[] = [];
    for (const { donde, costo } of ejemplos) {
      for (const [etiqueta, texto] of [
        ["", costo.formulaLegible],
        [" (variante)", costo.alternativa?.formulaLegible ?? ""],
      ] as const) {
        if (!texto) continue;
        for (const m of texto.match(PUNTO_MILES) ?? []) {
          problemas.push(`${donde}${etiqueta}: "${m}" usa punto de miles`);
        }
        for (const m of texto.match(COMA_DECIMAL) ?? []) {
          problemas.push(`${donde}${etiqueta}: "${m}" usa coma decimal`);
        }
      }
    }
    expect(problemas).toEqual([]);
  });

  it("la cuenta legible sigue valiendo lo que dice el ejemplo", () => {
    // Se evalúa la versión LEGIBLE —quitando separadores, signos de peso y
    // pasando los porcentajes a su fracción— y tiene que dar el mismo monto.
    const valor = (texto: string): number | null => {
      const limpio = texto
        .replace(/\$/g, "")
        .replace(/(\d),(\d{3})/g, "$1$2")
        .replace(/(\d),(\d{3})/g, "$1$2")
        .replace(/(\d+(?:\.\d+)?)\s*%/g, (_m, n) => String(Number(n) / 100))
        .replace(/[×·]/g, "*")
        .replace(/[−–—]/g, "-")
        .replace(/\s+/g, "");
      if (!/^[\d.+\-*/()]+$/.test(limpio)) return null;
      let i = 0;
      const expr = (): number | null => {
        let v = term();
        if (v === null) return null;
        while (limpio[i] === "+" || limpio[i] === "-") {
          const op = limpio[i++];
          const r = term();
          if (r === null) return null;
          v = op === "+" ? v + r : v - r;
        }
        return v;
      };
      const term = (): number | null => {
        let v = factor();
        if (v === null) return null;
        while (limpio[i] === "*" || limpio[i] === "/") {
          const op = limpio[i++];
          const r = factor();
          if (r === null) return null;
          v = op === "*" ? v * r : v / r;
        }
        return v;
      };
      const factor = (): number | null => {
        if (limpio[i] === "(") {
          i++;
          const v = expr();
          if (limpio[i] !== ")") return null;
          i++;
          return v;
        }
        const m = /^-?\d+(\.\d+)?/.exec(limpio.slice(i));
        if (!m) return null;
        i += m[0].length;
        return Number(m[0]);
      };
      const v = expr();
      return v === null || i !== limpio.length ? null : v;
    };

    const problemas: string[] = [];
    for (const { donde, costo } of ejemplos) {
      const v = valor(costo.formulaLegible);
      if (v === null) problemas.push(`${donde}: "${costo.formulaLegible}" no se puede evaluar`);
      else if (Math.abs(Math.round(v) - (costo.monto ?? 0)) > 1) {
        problemas.push(`${donde}: la cuenta legible da ${Math.round(v)} y el ejemplo ${costo.monto}`);
      }
    }
    expect(problemas).toEqual([]);
  });
});

describe("el PDF escribe sus propios números a la manera de la casa", () => {
  it("todo punto de miles o coma decimal está dentro de una cita", () => {
    const texto = execFileSync("pdftotext", [PDF, "-"], { encoding: "utf8" });
    // Las citas del documento van entre comillas angulares.
    const citas = texto.match(/«[^»]*»/g) ?? [];
    const dentroDeCita = (t: string) => citas.some((c) => c.includes(t));
    const fuera = new Set<string>();
    for (const m of texto.match(PUNTO_MILES) ?? []) if (!dentroDeCita(m)) fuera.add(m);
    for (const m of texto.match(COMA_DECIMAL) ?? []) if (!dentroDeCita(m)) fuera.add(m);
    expect([...fuera]).toEqual([]);
  });
});
