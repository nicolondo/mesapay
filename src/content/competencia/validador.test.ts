/**
 * El validador, puesto a prueba con datos deliberadamente malos.
 *
 * Cada caso copia los CSV reales a un directorio temporal, cambia UNA cosa
 * y corre el compilador contra esa copia. Si el compilador acepta la copia,
 * el caso falla: son las entradas que no pueden llegar a una página pública
 * de publicidad comparativa.
 *
 * La lista sale de la revisión independiente del PR #675, que probó 19
 * mutaciones y encontró que doce pasaban.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname ?? __dirname, "../../..");
const FUENTES = join(ROOT, "src/content/competencia/fuentes");
const temporales: string[] = [];

afterAll(() => {
  for (const dir of temporales) rmSync(dir, { recursive: true, force: true });
});

/** Corre el compilador sobre una copia mutada. Devuelve el error, o null. */
function compilar(mutar: (leer: (f: string) => string, escribir: (f: string, s: string) => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), "competencia-"));
  temporales.push(dir);
  cpSync(FUENTES, dir, { recursive: true });
  mutar(
    (f) => readFileSync(join(dir, f), "utf8"),
    (f, s) => writeFileSync(join(dir, f), s),
  );
  try {
    execFileSync(
      "node",
      ["scripts/build-competencia.mjs", "--fuentes", dir, "--salida", join(dir, "out.json")],
      { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return null;
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string };
    return `${err.stderr ?? ""}${err.stdout ?? ""}`;
  }
}

/* ---- lectura y escritura de CSV, para mutar un campo concreto ---- */

function parseCsv(texto: string): string[][] {
  const filas: string[][] = [];
  let fila: string[] = [];
  let campo = "";
  let entrecomillado = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (entrecomillado) {
      if (c === '"') {
        if (texto[i + 1] === '"') {
          campo += '"';
          i++;
        } else entrecomillado = false;
      } else campo += c;
      continue;
    }
    if (c === '"') entrecomillado = true;
    else if (c === ",") {
      fila.push(campo);
      campo = "";
    } else if (c === "\n") {
      fila.push(campo);
      filas.push(fila);
      fila = [];
      campo = "";
    } else if (c !== "\r") campo += c;
  }
  if (campo !== "" || fila.length) {
    fila.push(campo);
    filas.push(fila);
  }
  return filas.filter((f) => f.some((v) => v.trim() !== ""));
}

const serializeCsv = (filas: string[][]) =>
  `${filas.map((f) => f.map((v) => `"${v.replace(/"/g, '""')}"`).join(",")).join("\n")}\n`;

/** Cambia el valor de una columna en la primera fila que cumpla el predicado. */
function editarCampo(
  texto: string,
  columna: string,
  buscar: (fila: Record<string, string>) => boolean,
  valor: string,
): string {
  const filas = parseCsv(texto);
  const cols = filas[0];
  const j = cols.indexOf(columna);
  if (j < 0) throw new Error(`la prueba no encontró la columna ${columna}`);
  const i = filas.findIndex((f, idx) => {
    if (idx === 0) return false;
    const obj = Object.fromEntries(cols.map((c, k) => [c, f[k] ?? ""]));
    return buscar(obj);
  });
  if (i < 0) throw new Error("la prueba no encontró la fila que quería mutar");
  filas[i][j] = valor;
  return serializeCsv(filas);
}

/** Cambia una celda de la primera fila que cumpla el predicado. */
function editarCsv(
  texto: string,
  buscar: (fila: string) => boolean,
  cambiar: (fila: string) => string,
): string {
  const lineas = texto.split("\n");
  const i = lineas.findIndex((l, idx) => idx > 0 && buscar(l));
  if (i < 0) throw new Error("la prueba no encontró la fila que quería mutar");
  lineas[i] = cambiar(lineas[i]);
  return lineas.join("\n");
}

describe("el validador acepta las fuentes reales", () => {
  it("compila los CSV del repositorio sin tocar nada", () => {
    expect(compilar(() => {})).toBeNull();
  });
});

describe("el validador rechaza lo que no puede publicarse", () => {
  const rechaza = (
    nombre: string,
    mutar: Parameters<typeof compilar>[0],
    esperado: RegExp,
  ) => {
    it(nombre, () => {
      const error = compilar(mutar);
      expect(error, `la mutación «${nombre}» pasó el validador`).not.toBeNull();
      expect(error).toMatch(esperado);
    });
  };

  /* ---- cifras ---- */
  rechaza(
    "un precio con separador de miles, que se leería como otro número",
    (leer, escribir) =>
      escribir(
        "precios.csv",
        editarCsv(
          leer("precios.csv"),
          (l) => l.includes('"8.95"'),
          (l) => l.replace('"8.95"', '"8,950"'),
        ),
      ),
    /no es un número canónico/,
  );
  rechaza(
    "un precio negativo",
    (leer, escribir) =>
      escribir(
        "precios.csv",
        editarCsv(
          leer("precios.csv"),
          (l) => l.includes('"8.95"'),
          (l) => l.replace('"8.95"', '"-8.95"'),
        ),
      ),
    /es negativo/,
  );
  rechaza(
    "un importe en pesos con decimales",
    (leer, escribir) =>
      escribir(
        "costo_total.csv",
        editarCsv(
          leer("costo_total.csv"),
          (l) => l.includes('"119900"'),
          (l) => l.replace('"119900"', '"119900.5"'),
        ),
      ),
    /decimales y los importes en pesos son enteros/,
  );
  rechaza(
    "un precio marcado «no verificable» que publica una cifra",
    (leer, escribir) =>
      escribir(
        "precios.csv",
        editarCsv(
          leer("precios.csv"),
          (l) => l.includes('"no_verificable"') && l.includes('"no verificado"'),
          (l) => l.replace('"no verificado"', '"99000"'),
        ),
      ),
    /no_verificable. no puede publicar una cifra/,
  );
  rechaza(
    "un precio sin URL",
    (leer, escribir) =>
      escribir(
        "precios.csv",
        editarCsv(
          leer("precios.csv"),
          (l) => l.includes("https://bibisoft.co/planes-y-precios"),
          (l) => l.replace(/"https:\/\/bibisoft\.co\/planes-y-precios"/, '""'),
        ),
      ),
    /sin URL o sin fecha/,
  );
  rechaza(
    "una fecha que no existe en el calendario",
    (leer, escribir) =>
      escribir(
        "precios.csv",
        editarCsv(
          leer("precios.csv"),
          (l) => l.includes('"2026-12-08"'),
          (l) => l.replace('"2026-12-08"', '"2026-02-31"'),
        ),
      ),
    /no existe en el calendario/,
  );
  rechaza(
    "una fecha posterior al corte del estudio",
    (leer, escribir) =>
      escribir(
        "precios.csv",
        editarCsv(
          leer("precios.csv"),
          (l) => l.includes('"2026-12-08"'),
          (l) => l.replace('"2026-12-08"', '"2027-01-15"'),
        ),
      ),
    /posterior al corte/,
  );

  /* ---- ejemplos de costo ---- */
  rechaza(
    "un ejemplo sin sus condiciones",
    (leer, escribir) =>
      escribir(
        "costo_total.csv",
        editarCampo(
          leer("costo_total.csv"),
          "condiciones",
          (f) => f.calculable === "ejemplo_confirmado",
          "",
        ),
      ),
    /necesita su texto de condiciones/,
  );
  rechaza(
    "un ejemplo cuyo monto no es el que da su propia cuenta",
    (leer, escribir) =>
      escribir(
        "costo_total.csv",
        editarCsv(
          leer("costo_total.csv"),
          (l) => l.includes('"119900"') && l.includes("ejemplo_confirmado"),
          (l) => l.replace('"119900"', '"1000000"'),
        ),
      ),
    /y el ejemplo publica 1000000/,
  );

  /* ---- matriz ---- */
  rechaza(
    "un «parcial» sin alcance",
    (leer, escribir) =>
      escribir(
        "funcionalidades.csv",
        editarCampo(leer("funcionalidades.csv"), "alcance", (f) => f.valor === "parcial", ""),
      ),
    /necesita su alcance/,
  );
  rechaza(
    "un «no» sin la cita literal que lo excluye",
    (leer, escribir) =>
      escribir(
        "funcionalidades.csv",
        editarCampo(leer("funcionalidades.csv"), "cita_textual", (f) => f.valor === "no", ""),
      ),
    /necesita la cita literal/,
  );
  rechaza(
    "un «no» sin el alcance de la exclusión",
    (leer, escribir) =>
      escribir(
        "funcionalidades.csv",
        editarCampo(leer("funcionalidades.csv"), "alcance", (f) => f.valor === "no", ""),
      ),
    /necesita el alcance de la exclusión/,
  );
  rechaza(
    "una celda que falta en la taxonomía",
    (leer, escribir) => {
      const lineas = leer("funcionalidades.csv").split("\n");
      const i = lineas.findIndex((l, idx) => idx > 0 && l.includes('"A1"'));
      lineas.splice(i, 1);
      escribir("funcionalidades.csv", lineas.join("\n"));
    },
    /le falta la celda A1/,
  );

  /* ---- comisiones y reportes ---- */
  rechaza(
    "una tarifa fija sin fuente ni fecha",
    (leer, escribir) =>
      escribir(
        "comisiones_pago.csv",
        editarCsv(
          leer("comisiones_pago.csv"),
          (l) => l.includes("https://bold.co/tarifas") && l.includes('"300"'),
          (l) => l.replace(/"https:\/\/bold\.co\/tarifas","2026-12-08"/, '"",""'),
        ),
      ),
    /necesita fuente y fecha/,
  );
  rechaza(
    "una observación del reporte sin hoja ni celdas",
    (leer, escribir) =>
      escribir(
        "comisiones_pago.csv",
        editarCampo(
          leer("comisiones_pago.csv"),
          "hoja",
          (f) => f.tipo_fila === "reporte de banco",
          "",
        ),
      ),
    /no identifica hoja/,
  );
  rechaza(
    "una observación del reporte sin producto",
    (leer, escribir) =>
      escribir(
        "comisiones_pago.csv",
        editarCampo(
          leer("comisiones_pago.csv"),
          "producto",
          (f) => f.tipo_fila === "reporte de banco",
          "",
        ),
      ),
    /no identifica producto/,
  );

  /* ---- MESAPAY ---- */
  rechaza(
    "una ruta de código en una nota propia",
    (leer, escribir) =>
      escribir(
        "mesapay_funcionalidades.csv",
        leer("mesapay_funcionalidades.csv").replace(
          "Cada mesa tiene un QR",
          "Ver src/app/t/[slug]/menu/page.tsx. Cada mesa tiene un QR",
        ),
      ),
    /ruta de archivo interna/,
  );
  rechaza(
    "una ruta de documentación en una nota propia",
    (leer, escribir) =>
      escribir(
        "mesapay_funcionalidades.csv",
        leer("mesapay_funcionalidades.csv").replace(
          "Cada mesa tiene un QR",
          "Ver docs/colombia/manual.md. Cada mesa tiene un QR",
        ),
      ),
    /ruta de archivo interna/,
  );

  /* ---- afirmaciones y fuentes ---- */
  rechaza(
    "una afirmación publicable sin fuente",
    (leer, escribir) =>
      escribir(
        "afirmaciones.csv",
        editarCsv(
          leer("afirmaciones.csv"),
          (l) => l.startsWith('"H01"') || l.startsWith("H01,"),
          (l) => l.replace(/https:\/\/loggro\.com\/restobar\//, ""),
        ),
      ),
    /necesita fuente y fecha/,
  );
  rechaza(
    "una URL que no es una URL",
    (leer, escribir) =>
      escribir(
        "precios.csv",
        editarCsv(
          leer("precios.csv"),
          (l) => l.includes("https://bibisoft.co/planes-y-precios"),
          (l) => l.replace("https://bibisoft.co/planes-y-precios", "bibisoft"),
        ),
      ),
    /falta la URL de la fuente/,
  );

  /* ---- identificadores: lo que acaba en una plantilla ---- */
  // Un id llega al HTML del PDF y a los anclajes de la página. Aunque hoy
  // la taxonomía sólo tenga identificadores ordinarios, el compilador no
  // deja pasar uno con formato libre.
  rechaza(
    "un id de funcionalidad que no es de la taxonomía",
    (leer, escribir) =>
      escribir(
        "taxonomia.csv",
        editarCsv(
          leer("taxonomia.csv"),
          (l) => l.startsWith("A,Comensal,A1,"),
          (l) => l.replace(",A1,", ",<b>A1</b>,"),
        ),
      ),
    /no tiene el formato de la taxonomía/,
  );
  rechaza(
    "un perfil con un identificador libre",
    (leer, escribir) =>
      escribir(
        "perfiles.csv",
        editarCsv(
          leer("perfiles.csv"),
          (l) => l.startsWith("P1,") || l.startsWith('"P1"'),
          (l) => l.replace(/^("?)P1\1/, "$1Perfil 1$1"),
        ),
      ),
    /no tiene el formato P1, P2, P3/,
  );
});
