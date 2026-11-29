// Las dos consultas de este PR que filtran mesas por `kind` Y encima
// componen el alcance del mesero, con la consulta REAL contra
// PostgreSQL y los tres alcances que existen.
//
// El motivo: las dos condiciones caen sobre la MISMA clave —la nuestra
// (`kind != pos` en el Salón, `kind in (…)` en Mesas) y la del mesero
// (`kind != manual`)—. Compuestas con spreads, la segunda pisaba a la
// primera y al mesero se le colaba la fila del tiquete de caja. Acá se
// verifica la composición entera, no los helpers aislados.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { waiterCallTablesQuery } from "../src/lib/tables/waiterCallPlace";
import { floorTablesQuery } from "../src/lib/pos/posTableKind";
import { meseroTableWhere } from "../src/lib/tables/meseroTableFilter";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}

let restaurantId = "";
const called = new Date("2026-11-29T12:00:00Z");

beforeAll(async () => {
  const restaurant = await db.restaurant.create({
    data: { name: "Fixture llamadas", slug: `serve-calls-${randomUUID()}` },
  });
  restaurantId = restaurant.id;
  // Las cinco filas, todas con una llamada PENDIENTE (llamada sin ack).
  await db.table.createMany({
    data: (
      [
        { number: 1, label: "Terraza", kind: "standard" },
        { number: 0, label: "Mostrador", kind: "standard" },
        { number: -1, label: null, kind: "pickup" },
        { number: -100, label: "Factura manual", kind: "manual" },
        { number: -1000, label: "POS", kind: "pos" },
      ] as const
    ).map((t) => ({
      restaurantId,
      number: t.number,
      label: t.label,
      kind: t.kind,
      qrToken: randomUUID(),
      reservable: false,
      waiterCalledAt: called,
      waiterAckedAt: null,
    })),
  });
  // Y una sexta ya atendida: no debe salir en ningún alcance.
  await db.table.create({
    data: {
      restaurantId, number: 2, label: null, kind: "standard", qrToken: randomUUID(),
      waiterCalledAt: called, waiterAckedAt: new Date("2026-11-29T12:05:00Z"),
    },
  });
});

afterAll(async () => {
  await db.restaurant.deleteMany({ where: { id: restaurantId } });
  await db.$disconnect();
});

/** Los números que devuelve el Salón para un alcance dado. */
async function numbersFor(tableWhere?: ReturnType<typeof meseroTableWhere>) {
  const rows = await db.table.findMany({
    where: waiterCallTablesQuery(restaurantId, tableWhere),
    select: { number: true },
  });
  return rows.map((r) => r.number).sort((a, b) => a - b);
}

describe("llamadas pre-orden del Salón, consulta real", () => {
  it("el OPERADOR ve todo menos el tiquete de caja", async () => {
    // origin/main devolvía [-1000, -100, -1, 0, 1]; lo único que cambia
    // es que la fila `pos` ya no viaja.
    expect(await numbersFor(undefined)).toEqual([-100, -1, 0, 1]);
  });

  it("un MESERO sin sección pierde las facturas manuales Y el tiquete de caja", async () => {
    // Éste era el fallo: con spreads daba [-1000, -1, 0, 1] — su
    // `kind != manual` pisaba a nuestro `kind != pos`.
    const scope = meseroTableWhere({ scoped: false, tableNumbers: null, hideManual: true });
    expect(await numbersFor(scope)).toEqual([-1, 0, 1]);
  });

  it("un MESERO con mesas asignadas ve sólo las suyas", async () => {
    const scope = meseroTableWhere({ scoped: true, tableNumbers: [1], hideManual: true });
    expect(await numbersFor(scope)).toEqual([1]);
  });

  it("ninguna de las tres vistas trae la fila `pos`", async () => {
    for (const scope of [
      undefined,
      meseroTableWhere({ scoped: false, tableNumbers: null, hideManual: true }),
      meseroTableWhere({ scoped: true, tableNumbers: [1, 0, -1], hideManual: true }),
    ]) {
      expect(await numbersFor(scope)).not.toContain(-1000);
    }
  });

  it("una llamada ya atendida no sale en ningún alcance", async () => {
    expect(await numbersFor(undefined)).not.toContain(2);
  });
});

/** Los números que dibuja la pantalla de Mesas para un alcance dado. */
async function floorNumbersFor(tableWhere?: ReturnType<typeof meseroTableWhere>) {
  const rows = await db.table.findMany({
    where: floorTablesQuery(restaurantId, tableWhere),
    select: { number: true },
  });
  return rows.map((r) => r.number).sort((a, b) => a - b);
}

describe("la pantalla de Mesas, consulta real", () => {
  it("el OPERADOR ve el salón, la recogida y las facturas manuales", async () => {
    expect(await floorNumbersFor(undefined)).toEqual([-100, -1, 0, 1, 2]);
  });

  it("un MESERO sin sección no ve las facturas manuales NI el tiquete de caja", async () => {
    // Con spreads daba [-1000, -1, 0, 1, 2]: su `kind != manual` pisaba
    // a la lista de `kind` de la pantalla y colaba la fila `pos`.
    const scope = meseroTableWhere({ scoped: false, tableNumbers: null, hideManual: true });
    expect(await floorNumbersFor(scope)).toEqual([-1, 0, 1, 2]);
  });

  it("un MESERO con mesas asignadas ve sólo las suyas", async () => {
    const scope = meseroTableWhere({ scoped: true, tableNumbers: [1, 2], hideManual: true });
    expect(await floorNumbersFor(scope)).toEqual([1, 2]);
  });

  it("ninguna vista de Mesas trae la fila `pos`", async () => {
    for (const scope of [
      undefined,
      meseroTableWhere({ scoped: false, tableNumbers: null, hideManual: true }),
      meseroTableWhere({ scoped: true, tableNumbers: [-1000, 1], hideManual: true }),
    ]) {
      expect(await floorNumbersFor(scope)).not.toContain(-1000);
    }
  });
});
