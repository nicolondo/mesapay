/**
 * Los popups con scroll interno deben dejar el control de cierre siempre
 * visible: cabecera sticky vía `scrollDialogStickyHeader*` o hoja en
 * columnas (cabecera `shrink-0`, cuerpo `flex-1 overflow-y-auto`).
 */
import { readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname ?? __dirname, "../../..");
const leer = (p: string) => readFileSync(join(ROOT, p), "utf8");

function fuentes(dir = "src"): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const ruta = `${dir}/${e.name}`;
    if (e.isDirectory()) return fuentes(ruta);
    return e.isFile() && extname(e.name) === ".tsx" && !e.name.includes(".test.") ? [ruta] : [];
  });
}

/** Excepciones justificadas: sin sticky compartido pero cumplen la regla. */
const EXCEPCIONES: Record<string, string> = {
  "src/app/operator/reports/SoldOutDialog.tsx":
    "Cabecera con ✕ fuera del `max-h` que scrollea; solo la lista de ítems se desplaza.",
  "src/app/operator/insights/InsightsChat.tsx":
    "Hoja de conversaciones: título y ✕ en franja fija de AppDialog; scroll sólo en la lista.",
  "src/app/operator/OperatorMobileMenu.tsx":
    "Cajón lateral: cabecera fija `shrink-0`, navegación en `flex-1 overflow-y-auto`.",
  "src/app/operator/menu/BulkActions.tsx":
    "Diálogos en `flex flex-col` con cabecera `shrink-0` y cuerpo `flex-1 overflow-y-auto`.",
  "src/app/operator/recetas/detalle/RecipeDetail.tsx":
    "AppDialog pantalla completa: cabecera/toolbar fija; scroll en panel central `flex-1 overflow-y-auto`.",
  "src/app/operator/recetas/detalle/LineCards.tsx":
    "AppDialog en columna con cabecera `shrink-0` y cuerpo desplazable.",
  "src/app/operator/compras/oc/LineCards.tsx":
    "Mismo patrón AppDialog + cabecera fija + cuerpo con scroll.",
  "src/app/operator/inventario/BarcodeSheet.tsx":
    "Hoja flex-col: cabecera fuera del scroll del formulario.",
  "src/app/operator/inventario/CountDialogs.tsx":
    "Hojas en flex-col (`CountItemPicker`, categorías, nuevo insumo tras fix).",
  "src/app/comercial/equipo/CrmTeamClient.tsx":
    "SheetContent flex-col; cabecera `scrollDialogStickyHeaderCrm` / shrink-0.",
  "src/app/comercial/crm/CrmNewLeadSheet.tsx":
    "Sheet flex-col; cabecera fija y formulario en `overflow-y-auto flex-1`.",
  "src/app/comercial/calendario/CrmCalendarioClient.tsx":
    "Sheet flex-col; cabecera CRM sticky/shrink-0.",
  "src/app/comercial/crm/CrmPipelineClient.tsx":
    "Sheet con cabecera `scrollDialogStickyHeaderCrm`.",
  "src/app/comercial/crm/[id]/CrmLeadDetailClient.tsx":
    "Igual que pipeline CRM.",
  "src/app/operator/reports/ventas/_components/CategoryFilter.tsx":
    "Popover de filtro, no diálogo modal; lista corta acotada a 40dvh.",
  "src/app/operator/NavigationSearch.tsx":
    "Paleta de búsqueda: overlay con lista interna; cierre con Escape/backdrop.",
  "src/app/operator/nomina/NominaClient.tsx":
    "Hoja sin botón ✕ en cabecera (cierra con acciones del pie / backdrop según flujo).",
  "src/components/payments/TerminalResolveAction.tsx":
    "Resolución de terminal sin ✕ explícito; confirmación corta o acciones inferiores.",
  "src/components/payments/CashSettleModal.tsx":
    "Modal corto de caja sin scroll en práctica (sin `max-h` + overflow en contenedor).",
  "src/app/operator/horarios/kiosko/KioskoClient.tsx":
    "Grid de empleados acotado dentro de modal más grande; no desplaza la cabecera del kiosk.",
  "src/components/ui/AppDialog.tsx":
    "Envoltorio compartido; cada uso aplica sticky o flex-col en hijos.",
  "src/app/operator/settings/insumos/ImportInsumosSheet.tsx":
    "Hoja importación: `flex flex-col`, cabecera `shrink-0`.",
  "src/components/payments/BreBSheet.tsx":
    "Pantalla dedicada BreB; cierre por flujo de pago, no popup de formulario largo.",
  "src/app/admin/whatsapp/ConfirmDialog.tsx":
    "Confirmación de 2–3 líneas sin scroll significativo.",
};

const TIENE_SCROLL_DIALOG = /max-h-\[[^\]]+\][^"'\n]{0,80}overflow-y-auto|overflow-y-auto[^"'\n]{0,80}max-h-\[/;

/** Patrón columna: cabecera que no scrollea + cuerpo flex-1 overflow */
const PATRON_FLEX_COL =
  /flex[\s\S]{0,400}max-h-\[[\s\S]{0,400}flex-col[\s\S]{0,800}overflow-y-auto\s+flex-1|flex-col[\s\S]{0,400}shrink-0[\s\S]{0,800}flex-1[\s\S]{0,120}overflow-y-auto/;

function requiereSticky(archivo: string, fuente: string): boolean {
  if (!TIENE_SCROLL_DIALOG.test(fuente)) return false;
  if (EXCEPCIONES[archivo]) return false;
  if (/scrollDialogStickyHeader/.test(fuente)) return false;
  if (PATRON_FLEX_COL.test(fuente)) return false;
  // Sticky manual en el mismo archivo (ShiftPanel SheetTitle, etc.)
  if (/sticky top-0 z-10/.test(fuente) && /(?:✕|close|mp-icon-button|aria-label=\{t\("close)/.test(fuente)) {
    return false;
  }
  return true;
}

describe("cabeceras sticky en diálogos con scroll", () => {
  it("la utilidad compartida no compensa con -mt-* (provoca bleed sobre la cabecera)", () => {
    const util = leer("src/components/ui/scrollDialogStickyHeader.ts");
    expect(util).not.toMatch(/-mt-\d/);
  });
  const archivos = fuentes();

  it("hay fuentes .tsx", () => {
    expect(archivos.length).toBeGreaterThan(100);
  });

  it("cada hoja con max-h y overflow-y-auto usa sticky compartido, flex-col o excepción documentada", () => {
    const culpables: { archivo: string; motivo: string }[] = [];
    for (const archivo of archivos) {
      const fuente = leer(archivo);
      if (requiereSticky(archivo, fuente)) {
        culpables.push({
          archivo,
          motivo: "max-h + overflow-y-auto sin scrollDialogStickyHeader, flex-col ni excepción",
        });
      }
    }
    expect(culpables, JSON.stringify(culpables, null, 2)).toEqual([]);
  });

  it("las excepciones siguen existiendo (evitar entradas huérfanas)", () => {
    const faltantes = Object.keys(EXCEPCIONES).filter((a) => !archivos.includes(a));
    expect(faltantes).toEqual([]);
  });
});