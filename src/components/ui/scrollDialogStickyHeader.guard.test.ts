/**
 * Guardarraíl: en ningún popup la ✕ de cerrar se va con el scroll.
 *
 * Se analiza el JSX (no texto suelto) de cada `.tsx`: un botón de cierre
 * (glifo ✕/×, icono X o sólo un `<svg>`, con `onClose`/«close»/«cerrar»/
 * `set…Open(false)` en sus atributos) que esté DENTRO de un contenedor con
 * `overflow-auto`/`overflow-y-auto`/`-scroll` (o el cuerpo compartido
 * `scrollDialogBodyScroll`, o un `<dialog>`/`AppDialog` nativo, que desplaza
 * solo salvo `overflow-hidden` o las clases de hoja de workspace.css) tiene que colgar de un ancestro
 * `sticky` dentro de ese contenedor. Lo correcto es el patrón de columna de
 * `scrollDialogStickyHeader.ts`: cabecera `shrink-0` FUERA del área que
 * desplaza y cuerpo `flex-1 min-h-0 overflow-y-auto`.
 *
 * La versión anterior aprobaba un archivo entero con sólo nombrar la
 * utilidad y sólo miraba `overflow-y-auto`: 46 popups con la ✕ dentro del
 * scroll pasaban (detalle de mesa, pagos y carta del comensal, horarios,
 * inventario, compras, editar plato…).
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
 * Excepciones `archivo:línea` del botón, con su motivo. Vacía a propósito:
 * hoy ningún popup lo necesita. Añadir una exige justificar por qué la ✕
 * puede desplazarse (p. ej. el contenedor nunca llega a desbordar).
 */
const EXCEPCIONES: Record<string, string> = {};

const textoClase = (el: ts.JsxOpeningLikeElement) => {
  const attr = el.attributes.properties.find(
    (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === "className",
  );
  return attr?.initializer ? attr.initializer.getText() : "";
};
const SCROLL = /\boverflow-(?:y-)?(?:auto|scroll)\b|scrollDialogBodyScroll/;
const haceScroll = (clase: string) => SCROLL.test(clase);
/**
 * `dialog:modal` trae `overflow: auto` del navegador; `.mp-sheet`,
 * `.mp-fullscreen` y `.mp-navigation-drawer` (workspace.css) lo anulan.
 */
const dialogoNativoDesplaza = (el: ts.JsxOpeningLikeElement, clase: string) =>
  /^(?:AppDialog|dialog)$/.test(el.tagName.getText()) && !/\boverflow-hidden\b|\bmp-(?:sheet|fullscreen|navigation-drawer)\b/.test(clase);
const esSticky = (clase: string) => /\bsticky\b|scrollDialogStickyHeader(?:Nested|Crm)/.test(clase);

function esCierre(el: ts.JsxOpeningElement, nodo: ts.JsxElement) {
  if (el.tagName.getText() !== "button") return false;
  const contenido = nodo.children.map((c) => c.getText()).join("");
  const glifo =
    /[✕×]/.test(contenido) ||
    /\b(?:XIcon|CloseIcon)\b|<X\b|name="close"/.test(contenido) ||
    /^\s*<svg[\s\S]*<\/svg>\s*$/.test(contenido);
  const atributos = el.attributes.getText();
  return glifo && /close|cerrar|onClose|dismiss|set\w*(?:Open|Show)\w*\(false\)/i.test(atributos);
}

/** Botones de cierre que quedan dentro de un área con scroll sin ancestro sticky. */
export function cierresQueSeDesplazan(archivo: string, fuente: string): string[] {
  const sf = ts.createSourceFile(archivo, fuente, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const culpables: string[] = [];
  const visitar = (nodo: ts.Node, enScroll: boolean, conSticky: boolean) => {
    let scroll = enScroll;
    let sticky = conSticky;
    if (ts.isJsxElement(nodo) || ts.isJsxSelfClosingElement(nodo)) {
      const el = ts.isJsxElement(nodo) ? nodo.openingElement : nodo;
      const clase = textoClase(el);
      if (ts.isJsxElement(nodo) && scroll && !sticky && esCierre(nodo.openingElement, nodo)) {
        culpables.push(`${archivo}:${sf.getLineAndCharacterOfPosition(nodo.getStart()).line + 1}`);
      }
      if (haceScroll(clase) || dialogoNativoDesplaza(el, clase)) {
        scroll = true;
        sticky = false;
      } else if (scroll && esSticky(clase)) {
        sticky = true;
      }
    }
    ts.forEachChild(nodo, (hijo) => visitar(hijo, scroll, sticky));
  };
  visitar(sf, false, false);
  return culpables;
}

describe("la ✕ de los popups no se desplaza con el contenido", () => {
  it("la utilidad compartida no compensa con -mt-* (provoca que el contenido asome sobre la cabecera)", () => {
    expect(readFileSync(join(ROOT, "src/components/ui/scrollDialogStickyHeader.ts"), "utf8")).not.toMatch(/-mt-\d/);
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
    // `overflow-auto` (sin -y-) también desplaza; un icono SVG también cierra.
    const auto = `const E = () => (
      <div className="max-h-[92dvh] overflow-auto">
        <div className="flex justify-between"><h2>T</h2>
          <button onClick={() => setShowForm(false)}><svg viewBox="0 0 20 20"><path d="M0 0" /></svg></button></div>
      </div>);`;
    expect(cierresQueSeDesplazan("e.tsx", auto)).toEqual(["e.tsx:4"]);
    const nativo = `const F = () => (
      <AppDialog label="T" onClose={onClose} className="rounded-2xl">
        <div className="p-5"><button aria-label={t("close")} onClick={onClose}>{"✕"}</button></div>
      </AppDialog>);`;
    expect(cierresQueSeDesplazan("f.tsx", nativo)).toEqual(["f.tsx:3"]);
    expect(cierresQueSeDesplazan("g.tsx", nativo.replace("rounded-2xl", "rounded-2xl overflow-hidden"))).toEqual([]);
  });

  const archivos = fuentes();

  it("analiza todas las fuentes .tsx", () => {
    expect(archivos.length).toBeGreaterThan(100);
  });

  it("ningún botón de cierre queda dentro de un área con scroll (salvo excepción justificada)", () => {
    const culpables = archivos
      .flatMap((archivo) => {
        const fuente = readFileSync(join(ROOT, archivo), "utf8");
        return SCROLL.test(fuente) || /<(?:AppDialog|dialog)\b/.test(fuente) ? cierresQueSeDesplazan(archivo, fuente) : [];
      })
      .filter((ubicacion) => !EXCEPCIONES[ubicacion]);
    expect(culpables).toEqual([]);
  });

  it("cada excepción apunta a un botón de cierre que existe", () => {
    const vivas = new Set(
      archivos.flatMap((archivo) => cierresQueSeDesplazan(archivo, readFileSync(join(ROOT, archivo), "utf8"))),
    );
    expect(Object.keys(EXCEPCIONES).filter((u) => !vivas.has(u))).toEqual([]);
  });
});
