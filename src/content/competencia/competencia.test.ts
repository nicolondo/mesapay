/**
 * Guardarraíles del estudio de competencia. Corren en cada CI:
 *
 *  - `scripts/build-competencia.mjs --check` valida los CSV de `fuentes/`
 *    (51 celdas por competidor, valores permitidos, URL y fecha en toda cifra
 *    publicada, costos «calculables» que cuadran con su desglose) y falla si
 *    `estudio.json` quedó desactualizado respecto a los CSV.
 *  - El JSON publicado no filtra nada que no deba publicarse: ninguna ruta de
 *    código de MESAPAY, ninguna cifra sin fuente.
 *  - Los textos de la página existen en es/en/pt, incluidos los de cada tema
 *    pendiente de verificación.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import en from "../../../messages/en.json";
import es from "../../../messages/es.json";
import pt from "../../../messages/pt.json";
import { locales } from "@/i18n/config";
import {
  ESTUDIO,
  VALORES,
  celdasEnum,
  cifraCosto,
  competidoresPagos,
  competidoresReferencia,
  competidoresSoftware,
  competidoresWeb,
  perfilIds,
  resolvePerfil,
} from "./index";

const ROOT = join(import.meta.dirname ?? __dirname, "../../..");
const CATALOGS = { es, en, pt } as Record<string, Record<string, unknown>>;

describe("estudio de competencia: fuentes", () => {
  it("los CSV pasan la validación y estudio.json está al día", () => {
    // Si esto falla: `node scripts/build-competencia.mjs` dice qué celda,
    // qué cifra o qué fuente está mal, con archivo y línea.
    const out = execFileSync("node", ["scripts/build-competencia.mjs", "--check"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(out).toContain("estudio.json al día");
  });
});

describe("estudio de competencia: forma del JSON", () => {
  const ids = ESTUDIO.bloques.flatMap((b) => b.funcionalidades.map((f) => f.id));

  it("hay competidores, perfiles y los siete bloques de la taxonomía", () => {
    expect(ESTUDIO.competidores.length).toBeGreaterThan(0);
    expect(ESTUDIO.perfiles.length).toBeGreaterThan(0);
    expect(ESTUDIO.bloques.map((b) => b.id)).toEqual(["A", "B", "C", "D", "E", "F", "G"]);
    expect(ids.length).toBe(51);
    expect(new Set(ids).size).toBe(51);
  });

  it("cada competidor trae las 51 celdas y un costo por perfil", () => {
    for (const c of ESTUDIO.competidores) {
      expect(Object.keys(c.funcionalidades).sort(), c.nombre).toEqual([...ids].sort());
      for (const p of perfilIds()) expect(c.costos[p], `${c.nombre}/${p}`).toBeDefined();
      expect(c.planes.length, c.nombre).toBeGreaterThan(0);
    }
  });

  it("toda celda de sí/parcial/no/no verificado trae fuente con fecha", () => {
    const problems: string[] = [];
    for (const c of ESTUDIO.competidores) {
      for (const b of ESTUDIO.bloques) {
        for (const f of celdasEnum(b)) {
          const cell = c.funcionalidades[f.id];
          if (!VALORES.includes(cell.valor as (typeof VALORES)[number])) {
            problems.push(`${c.nombre}/${f.id}: valor "${cell.valor}"`);
          }
          if (!cell.url || !cell.fecha) problems.push(`${c.nombre}/${f.id}: sin fuente`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("todo costo cerrado cuadra con su desglose y todo abierto explica el motivo", () => {
    const problems: string[] = [];
    for (const c of ESTUDIO.competidores) {
      for (const p of perfilIds()) {
        const x = c.costos[p];
        const where = `${c.nombre}/${p}`;
        if (x.calculable) {
          const suma =
            (x.software ?? 0) + (x.documentos ?? 0) + (x.variable ?? 0) + (x.hardware ?? 0);
          if (x.total !== suma) problems.push(`${where}: ${x.total} ≠ desglose ${suma}`);
        } else {
          if (x.total !== null) problems.push(`${where}: «no calculable» con total`);
          if (!x.motivoNoCalculable) problems.push(`${where}: sin motivo`);
        }
        if (cifraCosto(x) !== null && (!x.url || !x.fecha)) {
          problems.push(`${where}: cifra sin fuente`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("MESAPAY tiene las 51 celdas con nota pública y sin rutas de código", () => {
    const m = ESTUDIO.mesapay.funcionalidades;
    expect(Object.keys(m).sort()).toEqual([...ids].sort());
    for (const [id, cell] of Object.entries(m)) {
      expect(VALORES, `${id}: ${cell.valor}`).toContain(cell.valor);
      expect(cell.nota.trim().length, id).toBeGreaterThan(0);
      expect(cell.nota, `${id}: la nota pública no puede citar código`).not.toMatch(
        /\b(src|prisma|node_modules)\/|\.tsx?\b/,
      );
    }
    // Las tres funcionalidades que el estudio registra como ausentes siguen
    // visibles: la credibilidad del estudio depende de que se vean.
    const ausentes = Object.entries(m)
      .filter(([, v]) => v.valor === "no")
      .map(([id]) => id);
    expect(ausentes.length).toBeGreaterThan(0);
  });

  it("los precios y la comisión de MESAPAY siguen sin publicarse", () => {
    // Los tiene sólo el dueño. Mientras sean null, la página muestra
    // «mensualidad fija por local, se cotiza en la demo» y el PDF igual.
    expect(ESTUDIO.mesapay.precios).toBeNull();
    expect(ESTUDIO.mesapay.comisionPagos).toBeNull();
  });

  it("la página publica sólo lo que opera en Colombia", () => {
    for (const c of competidoresWeb()) expect(c.clasificacion).not.toBe("referencia");
    for (const c of competidoresReferencia()) expect(c.clasificacion).toBe("referencia");
    expect(competidoresWeb().length + competidoresReferencia().length).toBe(
      ESTUDIO.competidores.length,
    );
    expect(competidoresSoftware().length + competidoresPagos().length).toBe(
      competidoresWeb().length,
    );
  });

  it("la comisión del procesador de MESAPAY no se publica, y queda dicho por qué", () => {
    const nombres = ESTUDIO.comisiones.proveedores.map((p) => p.proveedor.toLowerCase());
    expect(nombres.some((n) => n.includes("kushki"))).toBe(false);
    expect(ESTUDIO.comisiones.excluidas.length).toBeGreaterThan(0);
    for (const e of ESTUDIO.comisiones.excluidas) expect(e.motivo.length).toBeGreaterThan(20);
  });

  it("el selector de perfil sólo acepta perfiles del estudio", () => {
    const [primero] = perfilIds();
    expect(resolvePerfil(undefined)).toBe(primero);
    expect(resolvePerfil("P9")).toBe(primero);
    expect(resolvePerfil("../../etc")).toBe(primero);
    expect(resolvePerfil(perfilIds()[1])).toBe(perfilIds()[1]);
    expect(resolvePerfil([perfilIds()[1], "P9"])).toBe(perfilIds()[1]);
  });

  it("todas las fuentes son URLs con fecha de consulta", () => {
    expect(ESTUDIO.fuentes.length).toBeGreaterThan(0);
    for (const f of ESTUDIO.fuentes) {
      expect(f.url, f.url).toMatch(/^https?:\/\//);
      expect(f.fecha, f.url).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});

describe("estudio de competencia: textos trilingües", () => {
  const ns = (locale: string) =>
    (CATALOGS[locale].comparativa ?? {}) as Record<string, unknown>;

  it("el namespace `comparativa` existe en los tres idiomas", () => {
    for (const locale of locales) {
      expect(Object.keys(ns(locale)).length, locale).toBeGreaterThan(0);
    }
  });

  it("cada tema pendiente de verificación tiene su texto en es/en/pt", () => {
    expect(ESTUDIO.pendientes.length).toBeGreaterThan(0);
    const problems: string[] = [];
    const KEY = "comparativa.method.pendientes";
    for (const locale of locales) {
      const method = (ns(locale).method ?? {}) as Record<string, unknown>;
      const pend = (method.pendientes ?? {}) as Record<string, string>;
      for (const id of ESTUDIO.pendientes) {
        if (!pend[id]?.trim()) problems.push(`messages/${locale}.json: falta ${KEY}.${id}`);
      }
      for (const id of Object.keys(pend)) {
        if (!ESTUDIO.pendientes.includes(id)) {
          problems.push(`messages/${locale}.json: ${KEY}.${id} ya no está en pendientes.csv`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("cada bloque y cada valor de la matriz tienen etiqueta en es/en/pt", () => {
    const problems: string[] = [];
    for (const locale of locales) {
      const bloques = (ns(locale).bloques ?? {}) as Record<string, string>;
      const valores = (ns(locale).valores ?? {}) as Record<string, unknown>;
      for (const b of ESTUDIO.bloques) {
        if (!bloques[b.id]?.trim()) problems.push(`messages/${locale}.json: falta comparativa.bloques.${b.id}`);
      }
      for (const v of VALORES) {
        if (!valores[v]) problems.push(`messages/${locale}.json: falta comparativa.valores.${v}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("los tres catálogos tienen exactamente las mismas claves de `comparativa`", () => {
    const flat = (obj: unknown, prefix = ""): string[] =>
      obj && typeof obj === "object"
        ? Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
            v && typeof v === "object" ? flat(v, `${prefix}${k}.`) : [`${prefix}${k}`],
          )
        : [];
    const base = flat(ns("es")).sort();
    for (const locale of locales) expect(flat(ns(locale)).sort(), locale).toEqual(base);
  });
});
