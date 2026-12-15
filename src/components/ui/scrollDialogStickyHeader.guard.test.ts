/**
 * Guardarraíl de los popups con contenido que se desplaza.
 *
 * Se analiza el JSX (no texto suelto) de cada `.tsx` con el compilador de
 * TypeScript. Tres reglas:
 *
 * 1. Ningún botón de cierre se va con el scroll. Cuenta como cierre:
 *    - un `<button>` con glifo ✕/×, icono X o sólo un `<svg>`, con
 *      `onClose`/`onCancel`/«close»/«cerrar»/«cancel»/`set…Open(false)` en
 *      sus atributos (no los chips de quitar/borrar/limpiar);
 *    - un `<button>` cuyo texto es `{t("…close…")}` o «Cerrar» y que está en
 *      la cabecera, es decir, dentro del primer hijo del área que desplaza;
 *    - un subcomponente de cabecera (`<…Header onClose={…} />`).
 *    Si está DENTRO de un área que desplaza (`overflow-auto`/`-y-auto`/
 *    `-scroll`, `scrollDialogBodyScroll`, o un `<dialog>`/`AppDialog`, que
 *    desplaza solo salvo `overflow-hidden` o las clases de hoja de
 *    workspace.css, y siempre con `placement="center"` si no fija
 *    `overflowY: "hidden"` en línea) tiene que colgar de un ancestro
 *    `sticky top-*` dentro de esa área. Lo correcto es el patrón de columna
 *    de `scrollDialogStickyHeader.ts`: cabecera `shrink-0` FUERA del área que
 *    desplaza y cuerpo `flex-1 min-h-0 overflow-y-auto`.
 * 2. La cabecera compartida usa la misma superficie que su popup (una
 *    cabecera `bg-paper` en un popup `bg-op-surface` se ve clara en el tema
 *    oscuro del operador).
 * 3. Un pie `sticky bottom-0` no queda dentro de un área con relleno
 *    inferior: el contenido asoma por esa franja, debajo del pie. El relleno
 *    va en el propio pie (o éste lo compensa con `-mb-*`).
 */
import { readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname ?? __dirname, "../../..");

function fuentes(dir = "src"): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const ruta = `${dir}/${e.name}`;
    if (e.isDirectory()) return fuentes(ruta);
    return e.isFile() && extname(e.name) === ".tsx" && !e.name.includes(".test.") ? [ruta] : [];
  });
}

/**
 * Excepciones `archivo:línea`, con su motivo. Vacía a propósito: hoy ningún
 * popup la necesita. Añadir una exige justificar por qué no aplica.
 */
const EXCEPCIONES: Record<string, string> = {};

// Clases de las constantes de la utilidad, para saber qué superficie y qué
// relleno aporta cada `scrollDialog…` al usarla en un className.
const UTILIDAD = readFileSync(join(ROOT, "src/components/ui/scrollDialogStickyHeader.ts"), "utf8");
const FILA = UTILIDAD.match(/const HEADER_ROW =\s*"([^"]*)"/)?.[1] ?? "";
const CONSTANTES: Record<string, string> = Object.fromEntries(
  [...UTILIDAD.matchAll(/export const (\w+) =\s*(?:`([^`]*)`|"([^"]*)")/g)].map((m) => [
    m[1],
    (m[2] ?? m[3]).replace("${HEADER_ROW}", FILA),
  ]),
);
/** El className con las constantes de la utilidad sustituidas por sus clases. */
const expandir = (clase: string) =>
  clase.replace(/\$\{(\w+)\}|\b(scrollDialog\w+)\b/g, (todo, a, b) => CONSTANTES[a ?? b] ?? todo);

const atributo = (el: ts.JsxOpeningLikeElement, nombre: string) => {
  const attr = el.attributes.properties.find(
    (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === nombre,
  );
  return attr ? (attr.initializer ? attr.initializer.getText() : "true") : null;
};
const SCROLL = /\boverflow-(?:y-)?(?:auto|scroll)\b/;
const haceScroll = (clase: string) => SCROLL.test(clase);
/**
 * `dialog:modal` trae `overflow: auto` del navegador; `.mp-sheet`,
 * `.mp-fullscreen` y `.mp-navigation-drawer` (workspace.css) lo anulan, y
 * `AppDialog placement="center"` lo vuelve a poner en línea salvo que el uso
 * fije `overflowY: "hidden"`.
 */
const dialogoNativoDesplaza = (el: ts.JsxOpeningLikeElement, clase: string) => {
  if (!/^(?:AppDialog|dialog)$/.test(el.tagName.getText())) return false;
  const estilo = atributo(el, "style") ?? "";
  if (/overflowY:\s*["']hidden["']/.test(estilo)) return false;
  if (/["']center["']/.test(atributo(el, "placement") ?? "")) return true;
  return !/\boverflow-hidden\b|\bmp-(?:sheet|fullscreen|navigation-drawer)\b/.test(clase);
};
const esStickyArriba = (clase: string) => /\bsticky\b/.test(clase) && /\btop-/.test(clase);

const ATRIBUTOS_CIERRE = /close|cerrar|cancel|onClose|onCancel|dismiss|set\w*(?:Open|Show)\w*\(\s*false\s*\)/i;
const ATRIBUTOS_CHIP = /remove|quitar|delete|borrar|clear|limpiar|eliminar|deselect|toggle/i;

function esCierreConGlifo(el: ts.JsxOpeningElement, nodo: ts.JsxElement) {
  const contenido = nodo.children.map((c) => c.getText()).join("");
  const glifo =
    /[✕×]/.test(contenido) ||
    /\b(?:XIcon|CloseIcon)\b|<X\b|name="close"/.test(contenido) ||
    /^\s*<svg[\s\S]*<\/svg>\s*$/.test(contenido);
  const atributos = el.attributes.getText();
  return glifo && ATRIBUTOS_CIERRE.test(atributos) && !ATRIBUTOS_CHIP.test(atributos);
}
const esCierreDeTexto = (nodo: ts.JsxElement) =>
  /^\{\w*\(\s*["'][\w.]*close[\w.]*["']\s*\)\}$|^Cerrar$/i.test(nodo.children.map((c) => c.getText()).join("").trim());

/** Primer hijo de un área, sin contar los envoltorios de un solo hijo. */
function cabeceraDe(area: ts.JsxElement): ts.Node | undefined {
  let actual: ts.JsxElement = area;
  for (;;) {
    const hijos = actual.children.filter(
      (c): c is ts.JsxElement | ts.JsxSelfClosingElement => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c),
    );
    if (hijos.length === 1 && ts.isJsxElement(hijos[0])) actual = hijos[0];
    else return hijos[0];
  }
}
const contiene = (padre: ts.Node | undefined, nodo: ts.Node) =>
  !!padre && nodo.getStart() >= padre.getStart() && nodo.getEnd() <= padre.getEnd();

const linea = (sf: ts.SourceFile, nodo: ts.Node) => `${sf.fileName}:${sf.getLineAndCharacterOfPosition(nodo.getStart()).line + 1}`;

/** Botones de cierre que quedan dentro de un área con scroll sin ancestro sticky. */
export function cierresQueSeDesplazan(archivo: string, fuente: string): string[] {
  const sf = ts.createSourceFile(archivo, fuente, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const culpables: string[] = [];
  const visitar = (nodo: ts.Node, area: ts.JsxElement | null, sticky: boolean) => {
    let actual = area;
    let fijo = sticky;
    if (ts.isJsxElement(nodo) || ts.isJsxSelfClosingElement(nodo)) {
      const el = ts.isJsxElement(nodo) ? nodo.openingElement : nodo;
      const tag = el.tagName.getText();
      const clase = expandir(atributo(el, "className") ?? "");
      if (actual && !fijo) {
        const cierre =
          (ts.isJsxElement(nodo) && tag === "button" &&
            (esCierreConGlifo(nodo.openingElement, nodo) || (esCierreDeTexto(nodo) && contiene(cabeceraDe(actual), nodo)))) ||
          (/^[A-Z]\w*Header$/.test(tag) && atributo(el, "onClose") !== null);
        if (cierre) culpables.push(linea(sf, nodo));
      }
      if (ts.isJsxElement(nodo) && (haceScroll(clase) || dialogoNativoDesplaza(el, clase))) {
        actual = nodo;
        fijo = false;
      } else if (actual && esStickyArriba(clase)) {
        fijo = true;
      }
    }
    ts.forEachChild(nodo, (hijo) => visitar(hijo, actual, fijo));
  };
  visitar(sf, null, false);
  return culpables;
}

const SUPERFICIE = /(?:^|[\s"'`{])(bg-(?:op-surface|paper|bone))(?=[\s"'`}]|$)/;

/** Cabeceras compartidas cuyo fondo no es el del popup que las contiene. */
export function cabecerasConOtraSuperficie(archivo: string, fuente: string): string[] {
  const sf = ts.createSourceFile(archivo, fuente, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const culpables: string[] = [];
  const visitar = (nodo: ts.Node, fondo: string | null) => {
    let actual = fondo;
    if (ts.isJsxElement(nodo) || ts.isJsxSelfClosingElement(nodo)) {
      const el = ts.isJsxElement(nodo) ? nodo.openingElement : nodo;
      const original = atributo(el, "className") ?? "";
      const propio = expandir(original).match(SUPERFICIE)?.[1] ?? null;
      if (/scrollDialogSticky\w+/.test(original) && propio && fondo && propio !== fondo) {
        culpables.push(`${linea(sf, nodo)} (${propio} dentro de ${fondo})`);
      }
      if (propio) actual = propio;
    }
    ts.forEachChild(nodo, (hijo) => visitar(hijo, actual));
  };
  visitar(sf, null);
  return culpables;
}

const RELLENO_INFERIOR = /(?:^|[\s"'`{])(?:(?:sm|md|lg):)?(?:p|pb|py)-(?:\d|\[)/;

/** Pies `sticky bottom-0` dentro de un área que desplaza con relleno inferior. */
export function piesConFranjaDebajo(archivo: string, fuente: string): string[] {
  const sf = ts.createSourceFile(archivo, fuente, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const culpables: string[] = [];
  const visitar = (nodo: ts.Node, rellena: boolean) => {
    let actual = rellena;
    if (ts.isJsxElement(nodo) || ts.isJsxSelfClosingElement(nodo)) {
      const el = ts.isJsxElement(nodo) ? nodo.openingElement : nodo;
      const clase = expandir(atributo(el, "className") ?? "");
      if (haceScroll(clase)) {
        actual = RELLENO_INFERIOR.test(clase) || /padding(?:Bottom)?:/.test(atributo(el, "style") ?? "");
      } else if (rellena && /\bsticky\b/.test(clase) && /\bbottom-0\b/.test(clase) && !/(?:^|[\s"'`{])-mb-/.test(clase)) {
        culpables.push(linea(sf, nodo));
      }
    }
    ts.forEachChild(nodo, (hijo) => visitar(hijo, actual));
  };
  visitar(sf, false);
  return culpables;
}

describe("popups con contenido que se desplaza", () => {
  it("la utilidad compartida no compensa con -mt-* (provoca que el contenido asome sobre la cabecera)", () => {
    expect(UTILIDAD).not.toMatch(/-mt-\d/);
  });

  it("el detector distingue la ✕ dentro del scroll de la que está en una cabecera fija", () => {
    const dentro = `const A = () => (
      <div className="max-h-[90dvh] overflow-y-auto">
        <div className="flex justify-between"><h2>T</h2>
          <button aria-label={t("close")} onClick={onClose}>{"✕"}</button></div>
        <p>…</p>
      </div>);`;
    const columna = `const B = () => (
      <div className="flex flex-col overflow-hidden max-h-[90dvh]">
        <div className={scrollDialogStickyHeaderOp}>
          <button aria-label={t("close")} onClick={onClose}>{"✕"}</button></div>
        <div className={\`\${scrollDialogBodyScroll} px-5\`}><p>…</p></div>
      </div>);`;
    const sticky = `const C = () => (
      <div className="max-h-[90dvh] overflow-y-auto">
        <div className="sticky top-0 bg-paper"><button onClick={onClose}>{"✕"}</button></div>
      </div>);`;
    const chip = `const D = () => (
      <div className="max-h-40 overflow-y-auto"><button onClick={() => quitar(id)}>{"×"}</button></div>);`;
    expect(cierresQueSeDesplazan("a.tsx", dentro)).toEqual(["a.tsx:4"]);
    expect(cierresQueSeDesplazan("b.tsx", columna)).toEqual([]);
    expect(cierresQueSeDesplazan("c.tsx", sticky)).toEqual([]);
    expect(cierresQueSeDesplazan("d.tsx", chip)).toEqual([]);
  });

  it("también ve overflow-auto, iconos SVG, onCancel, sticky de abajo y diálogos nativos", () => {
    const auto = `const E = () => (
      <div className="max-h-[92dvh] overflow-auto">
        <div className="flex justify-between"><h2>T</h2>
          <button onClick={() => setShowForm(false)}><svg viewBox="0 0 20 20"><path d="M0 0" /></svg></button></div>
      </div>);`;
    expect(cierresQueSeDesplazan("e.tsx", auto)).toEqual(["e.tsx:4"]);
    const cancelar = `const F = () => (
      <div className="max-h-[90dvh] overflow-y-auto">
        <div className="flex"><button aria-label={t("cancel")} onClick={onCancel}>{"✕"}</button></div>
      </div>);`;
    expect(cierresQueSeDesplazan("f.tsx", cancelar)).toEqual(["f.tsx:3"]);
    // Un `sticky bottom-0` no sujeta la cabecera.
    expect(cierresQueSeDesplazan("g.tsx", cancelar.replace('className="flex"', 'className="sticky bottom-0 flex"'))).toEqual(["g.tsx:3"]);
    const nativo = `const H = () => (
      <AppDialog label="T" onClose={onClose} className="rounded-2xl">
        <div className="p-5"><button aria-label={t("close")} onClick={onClose}>{"✕"}</button></div>
      </AppDialog>);`;
    expect(cierresQueSeDesplazan("h.tsx", nativo)).toEqual(["h.tsx:3"]);
    expect(cierresQueSeDesplazan("i.tsx", nativo.replace("rounded-2xl", "rounded-2xl overflow-hidden"))).toEqual([]);
    // Centrado: AppDialog pone overflowY auto en línea aunque la clase diga hidden.
    const centrado = nativo.replace('className="rounded-2xl"', 'placement="center" className="rounded-2xl overflow-hidden"');
    expect(cierresQueSeDesplazan("j.tsx", centrado)).toEqual(["j.tsx:3"]);
    expect(cierresQueSeDesplazan("k.tsx", centrado.replace('placement="center"', 'placement="center" style={{ overflowY: "hidden" }}'))).toEqual([]);
  });

  it("ve el «Cerrar» de texto de la cabecera, pero no el de un pie de acciones", () => {
    const cabecera = `const L = () => (
      <div className="p-5 max-h-[90vh] overflow-auto">
        <div className="flex justify-between"><div>T</div>
          <button type="button" onClick={onClose}>{t("close")}</button></div>
        <p>…</p>
      </div>);`;
    expect(cierresQueSeDesplazan("l.tsx", cabecera)).toEqual(["l.tsx:4"]);
    const envuelta = `const M = () => (
      <AppDialog label="T" onClose={onClose} className="rounded-2xl"><div className="p-5">
        <header className="flex"><h2>T</h2><button onClick={onClose}>{t("close")}</button></header>
        <form>…</form>
      </div></AppDialog>);`;
    expect(cierresQueSeDesplazan("m.tsx", envuelta)).toEqual(["m.tsx:3"]);
    const pie = `const N = () => (
      <div className="p-5 max-h-[90vh] overflow-auto">
        <img src={url} alt="" />
        <button type="button" onClick={() => setOpen(false)}>{t("close")}</button>
      </div>);`;
    expect(cierresQueSeDesplazan("n.tsx", pie)).toEqual([]);
    const sub = `const O = () => (
      <div className="max-h-[90dvh] overflow-y-auto"><SheetHeader title="T" onClose={onClose} /><p>…</p></div>);`;
    expect(cierresQueSeDesplazan("o.tsx", sub)).toEqual(["o.tsx:2"]);
  });

  it("detecta una cabecera de otra superficie y un pie fijo sobre relleno", () => {
    const mezcla = `const P = () => (
      <div className="flex flex-col overflow-hidden bg-op-surface">
        <div className={scrollDialogStickyHeaderPaperSpaceY}>T</div>
      </div>);`;
    expect(cabecerasConOtraSuperficie("p.tsx", mezcla)).toEqual(["p.tsx:3 (bg-paper dentro de bg-op-surface)"]);
    expect(cabecerasConOtraSuperficie("q.tsx", mezcla.replace("PaperSpaceY", "Op"))).toEqual([]);
    const pie = `const R = () => (
      <div className={\`\${scrollDialogBodyScroll} px-5 pb-5\`}>
        <p>…</p>
        <div className="sticky bottom-0 bg-op-surface pt-3">Guardar</div>
      </div>);`;
    expect(piesConFranjaDebajo("r.tsx", pie)).toEqual(["r.tsx:4"]);
    expect(piesConFranjaDebajo("s.tsx", pie.replace(" pb-5", ""))).toEqual([]);
    expect(piesConFranjaDebajo("t.tsx", pie.replace("sticky bottom-0", "sticky bottom-0 -mb-5"))).toEqual([]);
  });

  const archivos = fuentes();
  const leidos = archivos.map((archivo) => [archivo, readFileSync(join(ROOT, archivo), "utf8")] as const);
  const todos = (detector: (archivo: string, fuente: string) => string[]) =>
    leidos.flatMap(([archivo, fuente]) => detector(archivo, fuente));

  it("analiza todas las fuentes .tsx", () => {
    expect(archivos.length).toBeGreaterThan(100);
  });

  it("ningún botón de cierre queda dentro de un área con scroll (salvo excepción justificada)", () => {
    expect(todos(cierresQueSeDesplazan).filter((u) => !EXCEPCIONES[u])).toEqual([]);
  });

  it("ninguna cabecera compartida cambia la superficie de su popup", () => {
    expect(todos(cabecerasConOtraSuperficie)).toEqual([]);
  });

  it("ningún pie fijo deja una franja de contenido debajo", () => {
    expect(todos(piesConFranjaDebajo).filter((u) => !EXCEPCIONES[u])).toEqual([]);
  });

  it("cada excepción apunta a algo que existe", () => {
    const vivas = new Set([...todos(cierresQueSeDesplazan), ...todos(piesConFranjaDebajo)]);
    expect(Object.keys(EXCEPCIONES).filter((u) => !vivas.has(u))).toEqual([]);
  });
});
