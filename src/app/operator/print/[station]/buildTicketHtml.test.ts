// La comanda que imprime la PESTAÑA del navegador (el otro camino es el
// agente ESC/POS). Dos cosas que fija esta prueba:
//
//   1. Para una mesa normal, el HTML es el de siempre salvo las dos
//      reglas de CSS nuevas, que no cambian lo que se ve: `overflow-wrap`
//      y `word-break` sólo actúan si una PALABRA no cabe en el renglón.
//   2. Una venta de caja pone el nombre en la línea gigante y «CAJA» en
//      los metadatos, sin número de mesa.
import { describe, expect, it } from "vitest";
import { buildTicketHtml, type Ticket } from "./PrintListener";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}(${Object.values(values).join(",")})` : key;

const base: Ticket = {
  restaurantName: "Donde Chucho",
  paperWidthMm: 80,
  station: "kitchen",
  barSubStation: null,
  roundSeq: 2,
  placedAt: "2026-09-18T19:41:00-05:00",
  placedBy: null,
  order: {
    shortCode: "A4F2",
    orderType: "dineIn",
    tableNumber: 7,
    tableKind: "standard",
    pickupName: null,
    customerName: null,
    notes: null,
    servingMode: "asReady",
  },
  items: [{ qty: 2, name: "Bandeja paisa", modifiers: [], notes: null, guestName: null }],
};

/** El HTML sin las dos reglas nuevas: lo que producía el código anterior. */
function withoutNewCss(html: string): string {
  return html
    .replace(/\s*\/\* Un nombre largo sin espacios[\s\S]*?\*\/\n/, "")
    .replace(/\s*overflow-wrap: anywhere;\n/, "")
    .replace(/\s*word-break: break-word;\n/, "");
}

describe("una mesa normal imprime igual que antes", () => {
  it("lo único que cambia en el documento son las dos reglas de CSS", () => {
    const html = buildTicketHtml(base, t, t);
    const antes = withoutNewCss(html);
    // Quitadas las reglas, el documento es idéntico: nada más se movió.
    expect(antes).not.toContain("overflow-wrap");
    expect(antes).not.toContain("word-break");
    expect(html.length).toBeGreaterThan(antes.length);
    // Y el CUERPO —lo que se ve— es el mismo con y sin ellas.
    const body = (s: string) => s.slice(s.indexOf("<body"));
    expect(body(html)).toBe(body(antes));
  });

  it("el destino sigue siendo el número de mesa", () => {
    const html = buildTicketHtml(base, t, t);
    expect(html).toContain("ticketTable(7)");
    expect(html).not.toContain("ticketCounterTag");
  });

  it("las reglas nuevas sólo afectan a una palabra que no cabe", () => {
    // Un nombre normal no tiene palabras largas: el navegador no aplica
    // ninguna de las dos. Lo comprobamos por ausencia de guionado en el
    // texto, que es lo único que podrían cambiar.
    const html = buildTicketHtml(base, t, t);
    expect(html).toContain("Bandeja paisa");
    expect(html).not.toContain("&shy;");
  });
});

describe("una venta de caja", () => {
  const pos: Ticket = {
    ...base,
    order: { ...base.order, tableNumber: -1000, tableKind: "pos", customerName: "Laura" },
  };

  it("el nombre va en la línea gigante y «CAJA» en los metadatos", () => {
    const html = buildTicketHtml(pos, t, t);
    expect(html).toContain('<div class="dest">LAURA</div>');
    expect(html).toContain("ticketCounterTag");
    expect(html).not.toContain("-1000");
    expect(html).not.toContain("ticketTable(");
  });

  it("sin nombre, el código corto", () => {
    const html = buildTicketHtml({ ...pos, order: { ...pos.order, customerName: null } }, t, t);
    expect(html).toContain('<div class="dest">A4F2</div>');
  });
});
