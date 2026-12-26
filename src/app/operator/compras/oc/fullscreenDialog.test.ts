/**
 * Ningún diálogo a pantalla completa fija su alto con una unidad de
 * viewport, y el que ocupa toda la pantalla trae sus dos resguardos.
 *
 * Por qué: en la app instalada de iOS el borde inferior del viewport de
 * los elementos fijos no llega al borde físico de la pantalla, y `100dvh`
 * mide menos que lo que el navegador pinta —la misma diferencia que
 * compensa `.mp-sheet` en `display-mode: standalone`—. Con `height:
 * 100dvh` el diálogo de «Nueva orden de compra» terminaba antes de abajo
 * y bajo el pie asomaba el fondo de la página (reporte del dueño del
 * 2026-12-10, con captura). El cajón de navegación pasó por lo mismo el
 * 2026-11-14: anclarse a los cuatro bordes y, además, pintar el fondo del
 * documento por si el navegador deja pantalla debajo.
 *
 * Esta prueba mira el código, no el navegador: la medición sólo se
 * reproduce en un iPhone y en CI no hay ni navegador ni servidor.
 */
import { readFileSync, readdirSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname ?? __dirname, "../../../../..");
const leer = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** Todos los .tsx de la app, para no vigilar sólo los dos conocidos. */
function fuentes(dir = "src"): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const ruta = `${dir}/${e.name}`;
    if (e.isDirectory()) return fuentes(ruta);
    return e.isFile() && extname(e.name) === ".tsx" && !e.name.includes(".test.") ? [ruta] : [];
  });
}

/** Alto en unidades de viewport: `h-dvh`, `h-screen`, `h-[100dvh]`… */
const UNIDAD_VIEWPORT = /^h-(?:dvh|svh|lvh|screen)!?$|^h-\[[^\]]*\d(?:dvh|svh|lvh|vh)[^\]]*\]!?$/;
/** Prefijo de pantalla: a partir de ahí ya no es el celular. */
const CON_PREFIJO = /^(?:sm|md|lg|xl|2xl|min-\[|max-\[|print|portrait|landscape):/;

/**
 * Las clases que recibe cada `<dialog>`: las de `AppDialog className="…"`
 * y las de un `<dialog className="…">` suelto.
 */
function clasesDeDialogos(fuente: string): string[] {
  const salida: string[] = [];
  // `[\s\S]` en vez de la bandera `s`: el target de TS no la admite.
  for (const m of fuente.matchAll(/<(?:AppDialog|dialog)\b[^>]*?className="([^"]*)"/g)) salida.push(m[1]);
  for (const m of fuente.matchAll(/<(?:AppDialog|dialog)\b(?:[^>"]|"[^"]*")*?className=\{?"([^"]*)"/g)) salida.push(m[1]);
  return salida;
}

describe("diálogos a pantalla completa en el celular", () => {
  const archivos = fuentes();

  it("hay .tsx que leer", () => {
    expect(archivos.length).toBeGreaterThan(100);
  });

  it("ningún diálogo fija su alto con una unidad de viewport en el celular", () => {
    // En escritorio es una tarjeta centrada y ahí sí puede fijar su alto
    // (`lg:h-[calc(100dvh-48px)]`); lo que no puede es hacerlo sin
    // prefijo, que es lo que aplica en el teléfono.
    const culpables: string[] = [];
    for (const archivo of archivos) {
      for (const clases of clasesDeDialogos(leer(archivo))) {
        for (const clase of clases.split(/\s+/).filter(Boolean)) {
          if (CON_PREFIJO.test(clase)) continue;
          if (UNIDAD_VIEWPORT.test(clase)) culpables.push(`${archivo}: «${clase}»`);
        }
      }
    }
    expect(culpables).toEqual([]);
  });

  it("los diálogos a pantalla completa usan la clase anclada a los cuatro bordes", () => {
    // Hoy son tres: «Nueva orden de compra», la ficha de receta y los
    // movimientos de un insumo. Si aparece otro, que sea con la misma clase.
    const usan = archivos.filter((a) => clasesDeDialogos(leer(a)).some((c) => c.split(/\s+/).includes("mp-fullscreen")));
    expect(usan.sort()).toEqual(
      [
        "src/app/operator/compras/oc/NewOrderForm.tsx",
        "src/app/operator/recetas/detalle/RecipeDetail.tsx",
        "src/app/operator/settings/insumos/IngredientMovementsPanel.tsx",
      ].map((p) => relative(".", p)),
    );
  });

  it("la clase .mp-fullscreen se ancla con inset y sin alto propio", () => {
    const css = leer("src/app/workspace.css");
    const bloque = /\.mp-fullscreen\s*\{([^}]*)\}/.exec(css);
    expect(bloque, "falta .mp-fullscreen en workspace.css").not.toBeNull();
    const reglas = bloque![1];
    expect(reglas).toMatch(/position:\s*fixed/);
    expect(reglas).toMatch(/inset:\s*0/);
    expect(reglas).toMatch(/height:\s*auto/);
    expect(reglas).toMatch(/max-height:\s*none/);
    // Ni una unidad de viewport dentro del bloque: es justo lo que falla
    // en el iPhone instalado.
    expect(reglas).not.toMatch(/\d(?:dvh|svh|lvh|vh|vmin|vmax)\b/);
  });

  it("y trae los dos resguardos del borde inferior de iOS", () => {
    const css = leer("src/app/workspace.css");
    // 1. Si el navegador deja pantalla por debajo de lo que pinta como
    //    fijo, lo que se ve ahí es el fondo del documento: mientras el
    //    diálogo está abierto, ese fondo es su misma superficie.
    const fondo = /html:has\(dialog\.mp-fullscreen\[open\]\)\s*\{([^}]*)\}/.exec(css);
    expect(fondo, "falta el fondo del documento para .mp-fullscreen").not.toBeNull();
    expect(fondo![1]).toMatch(/background-color:\s*var\(--op-surface\)/);
    // Va bajo @supports :has() (Firefox 107 del datáfono no lo tiene) y
    // sólo hasta lg, para no tocar el velo de escritorio.
    const alrededor = css.slice(Math.max(0, css.indexOf("html:has(dialog.mp-fullscreen") - 400), css.indexOf("html:has(dialog.mp-fullscreen"));
    expect(alrededor).toMatch(/@supports selector\(:has\(\*\)\)/);
    expect(alrededor).toMatch(/max-width:\s*1023\.98px/);
    // 2. En la app instalada se estira la diferencia, como .mp-sheet.
    const standalone = /@media all and \(display-mode: standalone\)[^{]*\{\s*\.mp-fullscreen\s*\{([^}]*)\}/.exec(css);
    expect(standalone, "falta la compensación de standalone para .mp-fullscreen").not.toBeNull();
    expect(standalone![1]).toMatch(/bottom:\s*calc\(100dvh - 100vh\)/);
  });

  it("el pie del celular lleva las áreas seguras dentro de sí", () => {
    // El fondo y el borde del pie llegan a los bordes de la pantalla y el
    // contenido queda sobre el indicador de inicio y fuera del sensor.
    const pie = leer("src/app/operator/compras/oc/OrderFooter.tsx");
    expect(pie).toMatch(/pb-\[env\(safe-area-inset-bottom\)\]/);
    expect(pie).toMatch(/pl-\[env\(safe-area-inset-left\)\]/);
    expect(pie).toMatch(/pr-\[env\(safe-area-inset-right\)\]/);
  });

  it("la hoja «Agregar producto» no repite el área segura de abajo", () => {
    // .mp-sheet ya la reserva: repetirla dejaba doble relleno bajo «Listo».
    expect(leer("src/app/operator/compras/oc/LineCards.tsx")).not.toMatch(/safe-area-inset-bottom/);
    expect(leer("src/app/workspace.css")).toMatch(/\.mp-sheet\s*\{[^}]*padding-bottom:\s*env\(safe-area-inset-bottom/);
  });

  it("el visor de evidencia en revisión de factura es más alto, queda fijo al desplazar y cabe sobre el pie en escritorio", () => {
    const compras = leer("src/app/operator/compras/ComprasClient.tsx");
    expect(compras).not.toMatch(/h-56 md:h-\[min\(56dvh,440px\)\]/);
    expect(compras).toMatch(/h-\[65dvh\]/);
    expect(compras).toMatch(/calc\(92dvh-18\.5rem\)/);
    // La cabecera ya no está dentro del scroll: el visor se fija arriba del cuerpo.
    expect(compras).toMatch(/md:sticky md:top-0/);
    expect(compras).toMatch(/invReviewPreviewExpand/);
  });

  it("las hojas de Compras reservan el área segura sólo mientras tocan el borde", () => {
    // Terminan en el borde inferior del viewport fijo; desde md: quedan
    // centradas y ahí el relleno extra sería espacio muerto. El relleno va
    // en el cuerpo que desplaza (la raíz es una columna con la cabecera
    // fuera del scroll). La de revisión de factura lo pone en su pie fijo,
    // también fuera del scroll (debajo del cuerpo).
    const compras = leer("src/app/operator/compras/ComprasClient.tsx");
    const hojas = [...compras.matchAll(/rounded-t-3xl[^"]*max-h-\[92dvh\][^"]*/g)].map((m) => m[0]);
    expect(hojas.length).toBeGreaterThanOrEqual(6);
    const cuerpos = [...compras.matchAll(/flex-1 min-h-0 overflow-y-auto[^"]*/g)].map((m) => m[0]);
    const conRelleno = cuerpos.filter((h) => /env\(safe-area-inset-bottom/.test(h));
    expect(conRelleno.length).toBe(5);
    for (const hoja of conRelleno) {
      expect(hoja, `hoja sin área segura: ${hoja.slice(0, 60)}…`).toMatch(/env\(safe-area-inset-bottom/);
      expect(hoja, `hoja sin reinicio en md: ${hoja.slice(0, 60)}…`).toMatch(/md:pb-/);
    }
    const pies = [...compras.matchAll(/data-testid="invoice-review-footer"\s+className="([^"]*)"/g)].map((m) => m[1]);
    expect(pies).toHaveLength(1);
    for (const pie of pies) {
      expect(pie, "pie fijo fuera del scroll").toMatch(/\bshrink-0\b/);
      expect(pie, `pie sin área segura: ${pie.slice(0, 60)}…`).toMatch(/env\(safe-area-inset-bottom/);
      expect(pie, `pie sin reinicio en md: ${pie.slice(0, 60)}…`).toMatch(/md:pb-/);
    }
  });
});
