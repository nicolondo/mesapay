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
import { readFileSync, readdirSync } from "node:fs";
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
  competidoresReferencia,
  competidoresWeb,
  ejemplosDeCosto,
  fuentesExtra,
  perfilIds,
  resolvePerfil,
  sinCifra,
} from "./index";

const ROOT = join(import.meta.dirname ?? __dirname, "../../..");
const CATALOGS = { es, en, pt } as Record<string, Record<string, unknown>>;
const leer = (p: string) => readFileSync(join(ROOT, p), "utf8");
const COMPONENTES = readdirSync(join(ROOT, "src/components/comparativa"))
  .filter((f) => f.endsWith(".tsx"))
  .map((f) => `src/components/comparativa/${f}`);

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

  it("los conteos del conjunto son los que entregó la verificación", () => {
    // Si cambian, es que entró una fase nueva: hay que actualizar también
    // lo que el informe del coordinador da por bueno.
    const enumIds = ESTUDIO.bloques
      .flatMap((b) => b.funcionalidades)
      .filter((f) => f.tipo === "enum")
      .map((f) => f.id);
    const conteo = { si: 0, parcial: 0, no: 0, no_verificado: 0 };
    for (const c of ESTUDIO.competidores) {
      for (const id of enumIds) {
        const v = c.funcionalidades[id].valor as keyof typeof conteo;
        conteo[v]++;
      }
    }
    expect(ESTUDIO.competidores.length).toBe(32);
    expect({ si: conteo.si, parcial: conteo.parcial, no: conteo.no }).toEqual({
      si: 142,
      parcial: 149,
      no: 3,
    });
    const estados = { ejemplo_confirmado: 0, ejemplo_condicional: 0, no_calculable: 0 };
    for (const c of ESTUDIO.competidores) {
      for (const p of perfilIds()) {
        const x = c.costos[p];
        if (x) estados[x.estado]++;
      }
    }
    expect(estados).toEqual({
      ejemplo_confirmado: 5,
      ejemplo_condicional: 8,
      no_calculable: 77,
    });
    expect(ESTUDIO.afirmaciones.length).toBe(14);
  });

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
      // Los escenarios de costo son opcionales (puede no haberse publicado
      // ninguno), pero o están los tres perfiles o no está ninguno.
      const conCosto = perfilIds().filter((p) => c.costos[p]);
      expect([0, perfilIds().length], `${c.nombre}: ${conCosto.join(", ")}`).toContain(
        conCosto.length,
      );
    }
  });

  it("toda celda acreditada trae fuente con fecha; una sin dato no la finge", () => {
    const problems: string[] = [];
    for (const c of ESTUDIO.competidores) {
      for (const b of ESTUDIO.bloques) {
        for (const f of celdasEnum(b)) {
          const cell = c.funcionalidades[f.id];
          const donde = `${c.nombre}/${f.id}`;
          if (!VALORES.includes(cell.valor as (typeof VALORES)[number])) {
            problems.push(`${donde}: valor "${cell.valor}"`);
          }
          if (cell.valor === "no_verificado") continue;
          if (!cell.url || !cell.fecha) problems.push(`${donde}: celda acreditada sin fuente`);
          // Un «no» sólo existe con exclusión expresa de la fuente.
          if (cell.valor === "no" && !cell.citaTextual && !cell.evidencia) {
            problems.push(`${donde}: «no» sin exclusión expresa`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("los ejemplos de costo llevan sus condiciones y no mezclan capas", () => {
    const problems: string[] = [];
    for (const c of ESTUDIO.competidores) {
      for (const p of perfilIds()) {
        const x = c.costos[p];
        if (!x) continue;
        const donde = `${c.nombre}/${p}`;
        if (x.esEjemplo) {
          if (x.monto === null) problems.push(`${donde}: ejemplo sin monto`);
          if (!x.condiciones) problems.push(`${donde}: ejemplo sin condiciones`);
          if (!["software", "pagos"].includes(x.capa)) problems.push(`${donde}: capa "${x.capa}"`);
          if (!x.url || !x.fecha) problems.push(`${donde}: ejemplo sin fuente`);
          if (x.alternativa && !x.alternativa.condiciones) {
            problems.push(`${donde}: variante sin condiciones propias`);
          }
        } else {
          // Una fila sin ejemplo NO publica cifras: ni total ni componentes.
          for (const [campo, v] of Object.entries({
            monto: x.monto,
            software: x.software,
            documentos: x.documentos,
            variable: x.variable,
            hardware: x.hardware,
          })) {
            if (v !== null) problems.push(`${donde}: «no calculable» con ${campo}`);
          }
          if (!x.motivo) problems.push(`${donde}: «no calculable» sin motivo`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("los ejemplos se listan por nombre, nunca por monto: no hay ranking", () => {
    for (const p of perfilIds()) {
      for (const capa of ["software", "pagos"] as const) {
        const nombres = ejemplosDeCosto(p, capa).map((x) => x.competidor.nombre);
        expect(nombres, `${p}/${capa}`).toEqual([...nombres].sort((a, b) => a.localeCompare(b, "es")));
        for (const { costo } of ejemplosDeCosto(p, capa)) expect(costo.capa).toBe(capa);
      }
      // Ningún competidor de la página aparece en dos listas a la vez, y el
      // total nunca supera a los publicados.
      const total =
        ejemplosDeCosto(p, "software").length +
        ejemplosDeCosto(p, "pagos").length +
        sinCifra(p).length;
      expect(total, p).toBeLessThanOrEqual(competidoresWeb().length);
      const conEscenario = competidoresWeb().filter((c) => c.costos[p]).length;
      expect(total, p).toBe(conEscenario);
    }
  });

  it("las afirmaciones publicables llevan texto, condición y fuente", () => {
    for (const a of ESTUDIO.afirmaciones) {
      expect(a.texto.trim().length, a.id).toBeGreaterThan(0);
      expect(a.url, a.id).toMatch(/^https?:\/\//);
      expect(a.fecha, a.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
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

  it("el precio de MESAPAY sigue sin fijarse", () => {
    // Lo fija el dueño cuando vea los costos de la competencia. Mientras
    // sea null, la página no muestra tarifa propia ni ejemplos de costo
    // propios, y el estudio no se puede marcar como verificado.
    expect(ESTUDIO.mesapay.precios).toBeNull();
  });

  it("no se puede publicar el estudio como verificado sin precio propio", () => {
    expect(
      ESTUDIO.verificado && ESTUDIO.mesapay.precios === null,
      "marcar `verificado` exige antes el precio por plan de MESAPAY",
    ).toBe(false);
  });

  // Un estudio que se publica no cuenta quién decide un precio ni qué falta
  // por comunicar dentro de la casa: dice lo que el documento incluye y lo
  // que no. La lista va por idioma —reintroducir la frase en inglés o en
  // portugués tiene que doler igual que en español— y las dos claves que
  // el lector ve se comprueban además una a una, para que mover el texto a
  // otra clave no esquive la prueba.
  const INTERNAS: Record<string, string[]> = {
    comun: ["pendiente_confirmar"],
    es: [
      "el dueño",
      "lo fijará",
      "todavía no ha comunicado",
      "aún no ha comunicado",
      "no ha comunicado",
      "sin definir",
    ],
    en: [
      "the owner",
      "will set it",
      "has not yet stated",
      "has not yet communicated",
      "not yet told us",
      "to be defined",
      "undefined price",
    ],
    pt: [
      "o dono",
      "vai defini-lo",
      "ainda não informou",
      "ainda não comunicou",
      "sem definir",
    ],
  };
  const CLAVES_VISIBLES = [
    ["prices", "mesapay", "note"],
    ["payments", "mesapayPending"],
  ] as const;
  const buscar = (texto: string, frases: string[]) =>
    frases.filter((f) => texto.toLowerCase().includes(f.toLowerCase()));

  it.each(locales)("el catálogo %s no habla de decisiones internas", (locale) => {
    const comparativa = CATALOGS[locale].comparativa as Record<string, unknown>;
    const frases = [...INTERNAS.comun, ...(INTERNAS[locale] ?? [])];
    expect(buscar(JSON.stringify(comparativa), frases)).toEqual([]);
    for (const ruta of CLAVES_VISIBLES) {
      const valor = ruta.reduce<unknown>(
        (o, k) => (o as Record<string, unknown> | undefined)?.[k],
        comparativa,
      );
      expect(typeof valor, `${locale}: falta ${ruta.join(".")}`).toBe("string");
      expect(buscar(String(valor), frases), `${locale}.${ruta.join(".")}`).toEqual([]);
    }
  });

  it("ni la plantilla del PDF ni los componentes hablan de decisiones internas", () => {
    // Los dos están escritos en español, así que les toca esa lista.
    const frases = [...INTERNAS.comun, ...INTERNAS.es];
    const encontradas: string[] = [];
    for (const archivo of ["scripts/build-competencia-pdf.mjs", ...COMPONENTES]) {
      for (const f of buscar(leer(archivo), frases)) encontradas.push(`${archivo}: «${f}»`);
    }
    expect(encontradas).toEqual([]);
  });

  it("la comisión declarada por MESAPAY se publica con su fuente y sus pendientes", () => {
    const c = ESTUDIO.mesapay.comisionPagos;
    if (c === null) return; // todavía no declarada
    expect(c.tasa).toBeGreaterThan(0);
    expect(c.canal.length).toBeGreaterThan(0);
    expect(c.franquicias.length).toBeGreaterThan(0);
    expect(c.fecha, "la declaración necesita fecha").toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(c.fuente, "la declaración dice de quién viene").toMatch(/MESAPAY/);
    // Lo que no se ha comunicado se nombra como pendiente; nunca se rellena.
    const permitidos = ["iva", "fijo", "otrasFranquicias", "creditoDebito", "plazoAbono"];
    for (const k of c.pendientes) expect(permitidos).toContain(k);
    expect(JSON.stringify(c)).not.toContain("pendiente_confirmar");
  });

  it("cada escenario expone todas sus fuentes, no sólo la principal", () => {
    // Lo que la web imprime en cada fila sale de aquí, igual que el PDF:
    // el cupo de terminales de Alegra vive en su manual y la condición de
    // Toteat en sus términos. Perder una es perder el respaldo del dato.
    const extras = (nombre: string, perfil: string) => {
      const c = ESTUDIO.competidores.find((x) => x.nombre.startsWith(nombre));
      return fuentesExtra(c!.costos[perfil]);
    };
    expect(extras("Alegra", "P1")).toContain(
      "https://ayuda.alegra.com/col/configura-tus-terminales-para-facturar-en-el-pos",
    );
    for (const perfil of ["P1", "P2", "P3"]) {
      expect(extras("Toteat", perfil), `Toteat ${perfil}`).toContain(
        "https://toteat.com/es-co/terminos-y-condiciones",
      );
    }
    expect(extras("Gestro", "P1")).toContain("https://somosgestro.com/facturacion-electronica/");
    // Nunca se repite la principal ni entra un hueco.
    for (const c of ESTUDIO.competidores) {
      for (const [perfil, costo] of Object.entries(c.costos)) {
        const extra = fuentesExtra(costo);
        expect(new Set(extra).size, `${c.nombre}/${perfil}`).toBe(extra.length);
        expect(extra, `${c.nombre}/${perfil}`).not.toContain(costo.url);
        for (const u of extra) expect(u, `${c.nombre}/${perfil}`).toMatch(/^https?:\/\//);
      }
    }
  });

  it("con el precio sin fijar, MESAPAY no aparece en los ejemplos de costo", () => {
    if (ESTUDIO.mesapay.precios !== null) return;
    for (const p of perfilIds()) {
      for (const capa of ["software", "pagos"] as const) {
        const nombres = ejemplosDeCosto(p, capa).map((x) => x.competidor.nombre);
        expect(nombres, `${p}/${capa}`).not.toContain("MESAPAY");
      }
    }
  });

  it("la página publica sólo las fichas marcadas para la web", () => {
    for (const c of competidoresWeb()) expect(c.enWeb, c.nombre).toBe(true);
    for (const c of competidoresReferencia()) expect(c.enWeb, c.nombre).toBe(false);
    expect(competidoresWeb().length + competidoresReferencia().length).toBe(
      ESTUDIO.competidores.length,
    );
  });

  it("a las comisiones no se les añade ningún impuesto por nuestra cuenta", () => {
    // La tasa se publica tal como la publica el proveedor; lo que él declara
    // sobre impuestos va en su propia columna, con sus palabras.
    for (const p of ESTUDIO.comisiones.proveedores) {
      for (const f of p.filas) {
        expect(f.tasa, `${p.proveedor}: la tasa no puede venir calculada`).not.toMatch(/×\s*1[.,]19/);
      }
    }
  });

  it("cada observación del reporte regulatorio dice de quién, de qué y de cuándo", () => {
    for (const r of ESTUDIO.comisiones.reportes) {
      const donde = `${r.entidad}/${r.hoja}`;
      for (const campo of ["bancoReportante", "red", "producto", "segmento", "periodo", "metrica"] as const) {
        expect(r[campo].trim().length, `${donde}: ${campo}`).toBeGreaterThan(0);
      }
      expect(r.url, donde).toMatch(/^https?:\/\//);
    }
  });

  it("la matriz destacada sale de los datos, no de una lista de nombres", () => {
    const { destacada } = ESTUDIO.resumen;
    const prioritarias = ESTUDIO.bloques
      .flatMap((b) => b.funcionalidades)
      .filter((f) => f.prioritaria)
      .map((f) => f.id);
    expect(destacada.funcionalidades.sort()).toEqual([...prioritarias].sort());
    expect(destacada.funcionalidades.length).toBeGreaterThan(0);
    const web = new Set(competidoresWeb().map((c) => c.id));
    for (const id of destacada.competidores) {
      expect(web, `${id} no está en la página`).toContain(id);
      const c = competidoresWeb().find((x) => x.id === id)!;
      const acreditadas = destacada.funcionalidades.filter((f) => {
        const v = c.funcionalidades[f]?.valor;
        return v && v !== "no_verificado";
      }).length;
      expect(acreditadas, `${id}: ${acreditadas} celdas`).toBeGreaterThanOrEqual(destacada.umbral);
    }
    // Y nadie que no llegue al umbral se cuela.
    for (const c of competidoresWeb()) {
      const acreditadas = destacada.funcionalidades.filter((f) => {
        const v = c.funcionalidades[f]?.valor;
        return v && v !== "no_verificado";
      }).length;
      if (acreditadas >= destacada.umbral) expect(destacada.competidores).toContain(c.id);
    }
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
