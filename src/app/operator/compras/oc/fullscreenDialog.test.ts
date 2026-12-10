/**
 * Los diálogos que ocupan toda la pantalla del celular no fijan su alto con
 * una unidad de viewport.
 *
 * Por qué: en la app instalada de iOS el borde inferior del viewport de los
 * elementos fijos no llega al borde físico de la pantalla, y `100dvh` mide
 * menos que lo que el navegador pinta —la misma diferencia que compensa
 * `.mp-sheet` en `display-mode: standalone`, `100vh − 100dvh`—. Con
 * `height: 100dvh` el diálogo de «Nueva orden de compra» terminaba antes de
 * abajo y bajo el pie asomaba el fondo de la página (reporte del dueño del
 * 2026-12-10, con captura). Anclado a los cuatro bordes, su alto ES el del
 * área pintada.
 *
 * Esta prueba mira el código, no el navegador: la medición sólo se
 * reproduce en un iPhone y en CI no hay ni navegador ni servidor.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname ?? __dirname, "../../../../..");
const leer = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** Diálogos a pantalla completa (la clase compartida los define). */
const PANTALLA_COMPLETA = [
  "src/app/operator/compras/oc/NewOrderForm.tsx",
  "src/app/operator/recetas/detalle/RecipeDetail.tsx",
];
/** Alturas de viewport: lo que no puede volver al tamaño del móvil. */
const UNIDAD_VIEWPORT = /\bh-(?:dvh|svh|lvh|screen)\b|\bh-\[[^\]]*\b\d+(?:dvh|svh|lvh|vh)\b/;

describe("diálogos a pantalla completa en el celular", () => {
  it.each(PANTALLA_COMPLETA)("%s usa la clase anclada a los cuatro bordes", (archivo) => {
    const fuente = leer(archivo);
    const clases = [...fuente.matchAll(/className="([^"]*mp-fullscreen[^"]*)"/g)].map((m) => m[1]);
    expect(clases.length, `${archivo}: ningún diálogo usa .mp-fullscreen`).toBe(1);
    // En escritorio es una tarjeta centrada y ahí sí puede fijar su alto;
    // lo que no puede es hacerlo en el celular, sin prefijo de pantalla.
    const movil = clases[0]
      .split(/\s+/)
      .filter((c) => c && !/^(?:sm|md|lg|xl|2xl|min-\[)/.test(c));
    for (const clase of movil) {
      expect(UNIDAD_VIEWPORT.test(clase), `${archivo}: «${clase}» fija el alto con una unidad de viewport`).toBe(false);
    }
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

  it("el pie del celular lleva el área segura de abajo", () => {
    // El fondo del pie llega al borde y el contenido queda sobre el
    // indicador de inicio: el relleno va dentro del propio pie.
    const pie = leer("src/app/operator/compras/oc/OrderFooter.tsx");
    expect(pie).toMatch(/pb-\[env\(safe-area-inset-bottom\)\]/);
  });

  it("las hojas de Compras también reservan el área segura de abajo", () => {
    // Terminan en el borde inferior del viewport fijo: sin esto, su último
    // botón queda bajo el indicador de inicio del iPhone. Las que ponen su
    // propio relleno lo suman ahí; la de revisión de factura lo pone en el
    // pie pegajoso que lleva dentro, que es lo que toca el borde.
    const compras = leer("src/app/operator/compras/ComprasClient.tsx");
    const hojas = [...compras.matchAll(/rounded-t-3xl[^"]*max-h-\[92dvh\][^"]*/g)].map((m) => m[0]);
    expect(hojas.length).toBeGreaterThanOrEqual(6);
    const conRelleno = hojas.filter((h) => /\bp-5\b/.test(h));
    expect(conRelleno.length).toBe(5);
    for (const hoja of conRelleno) {
      expect(hoja, `hoja sin área segura: ${hoja.slice(0, 60)}…`).toMatch(/env\(safe-area-inset-bottom/);
    }
    const pegajosos = [...compras.matchAll(/className="sticky bottom-0[^"]*"/g)].map((m) => m[0]);
    expect(pegajosos.length).toBeGreaterThanOrEqual(1);
    for (const pie of pegajosos) {
      expect(pie, `pie pegajoso sin área segura: ${pie.slice(0, 60)}…`).toMatch(/env\(safe-area-inset-bottom/);
    }
  });
});
