import { describe, expect, it } from "vitest";
import {
  UNNAMED_ORDER_FALLBACK,
  groupsPerOrder,
  orderCallName,
  orderPlace,
  orderPlaceLabel,
} from "./orderPlace";

const code = "002A77-77C496-58E6EF-6C25C8";
const base = { shortCode: code, tableNumber: 7, tableKind: "standard" };

describe("orderCallName", () => {
  it("prefiere el nombre que captura la caja", () => {
    expect(orderCallName({ ...base, customerName: "Laura", pickupName: "Ana" })).toEqual({
      name: "Laura",
      named: true,
    });
  });
  it("cae al nombre de la recogida cuando la caja no capturó ninguno", () => {
    expect(orderCallName({ ...base, pickupName: "Ana" })).toEqual({ name: "Ana", named: true });
  });
  it("sin ningún nombre usa el código corto y avisa que no hay nombre", () => {
    expect(orderCallName(base)).toEqual({ name: "002A77", named: false });
  });
  it.each(["", "   ", "\n"])("un nombre en blanco (%j) no cuenta como nombre", (blank) => {
    expect(orderCallName({ ...base, customerName: blank, pickupName: blank })).toEqual({
      name: "002A77",
      named: false,
    });
  });
  it("recorta los espacios de los lados", () => {
    expect(orderCallName({ ...base, customerName: "  Laura  " }).name).toBe("Laura");
  });
});

describe("orderPlace", () => {
  it("una mesa del salón es una mesa", () => {
    expect(orderPlace(base)).toEqual({ kind: "table", number: 7 });
  });
  it("el mostrador de un comercio counter es la mesa 0, no una fila oculta", () => {
    expect(orderPlace({ ...base, tableNumber: 0 })).toEqual({ kind: "table", number: 0 });
  });
  it("un pedido de recogida es de recogida aunque la fila sea otra", () => {
    expect(orderPlace({ ...base, orderType: "pickup", pickupName: "Ana" })).toEqual({
      kind: "pickup",
      call: { name: "Ana", named: true },
    });
  });
  it("la mesa oculta de recogida (-1) también", () => {
    expect(orderPlace({ ...base, tableNumber: -1, tableKind: "pickup", pickupName: "Ana" })).toEqual({
      kind: "pickup",
      call: { name: "Ana", named: true },
    });
  });
  it("una factura manual no es una mesa (antes decía «Mesa -100»)", () => {
    expect(orderPlace({ ...base, tableNumber: -100, tableKind: "manual" })).toEqual({
      kind: "manual",
      call: { name: "002A77", named: false },
    });
  });
  it("un tiquete del POS es una venta de caja con su nombre", () => {
    expect(
      orderPlace({ ...base, tableNumber: -1000, tableKind: "pos", customerName: "Laura" }),
    ).toEqual({ kind: "counter", call: { name: "Laura", named: true } });
  });
  it("un tiquete del POS sin nombre se identifica con el código corto", () => {
    expect(orderPlace({ ...base, tableNumber: -1001, tableKind: "pos" })).toEqual({
      kind: "counter",
      call: { name: "002A77", named: false },
    });
  });
  it("sin `kind`, cualquier número negativo cae a caja — nunca «Mesa -1000»", () => {
    for (const tableNumber of [-2, -100, -1000, -9999]) {
      expect(orderPlace({ shortCode: code, tableNumber }).kind).toBe("counter");
    }
  });
  it("el `kind` manda sobre el número", () => {
    expect(orderPlace({ ...base, tableNumber: -1000, tableKind: "manual" }).kind).toBe("manual");
  });
});

describe("groupsPerOrder", () => {
  it("las mesas del salón agrupan sus rondas juntas", () => {
    expect(groupsPerOrder(orderPlace(base))).toBe(false);
  });
  it.each([
    ["pickup", { ...base, tableNumber: -1, tableKind: "pickup" }],
    ["pos", { ...base, tableNumber: -1000, tableKind: "pos" }],
    ["manual", { ...base, tableNumber: -100, tableKind: "manual" }],
  ])("una fila oculta (%s) agrupa por cuenta, no por fila", (_name, input) => {
    expect(groupsPerOrder(orderPlace(input))).toBe(true);
  });
});

describe("orderCallName — el contrato del nombre", () => {
  it("colapsa saltos de línea: una tarjeta de cocina es de una línea", () => {
    expect(orderCallName({ ...base, customerName: "Laura\nGómez" }).name).toBe("Laura Gómez");
  });
  it("corta un nombre larguísimo en el tope", () => {
    expect(orderCallName({ ...base, customerName: "z".repeat(200) }).name).toHaveLength(40);
  });
  it("nunca devuelve cadena vacía, ni con el código corrupto", () => {
    for (const shortCode of ["", "   ", "-"]) {
      const call = orderCallName({ ...base, shortCode, customerName: null, pickupName: null });
      expect(call.named).toBe(false);
      expect(call.name.length).toBeGreaterThan(0);
      expect(call.name).toBe(UNNAMED_ORDER_FALLBACK);
    }
  });
  it("un nombre solo de espacios no cuenta como nombre", () => {
    expect(orderCallName({ ...base, customerName: " \n\t " })).toEqual({
      name: "002A77",
      named: false,
    });
  });
});

describe("orderPlaceLabel", () => {
  it("una mesa con etiqueta usa la clave con etiqueta", () => {
    expect(orderPlaceLabel({ kind: "table", number: 7 }, { label: "Terraza" })).toEqual({
      key: "tableWithLabel",
      values: { number: 7, label: "Terraza" },
    });
    expect(orderPlaceLabel({ kind: "table", number: 7 })).toEqual({
      key: "table",
      values: { number: 7 },
    });
  });
  it("cada lugar oculto tiene su clave con el nombre", () => {
    const call = { name: "Laura", named: true };
    expect(orderPlaceLabel({ kind: "counter", call })).toEqual({
      key: "counter",
      values: { name: "Laura" },
    });
    expect(orderPlaceLabel({ kind: "pickup", call })).toEqual({
      key: "pickup",
      values: { name: "Laura" },
    });
    expect(orderPlaceLabel({ kind: "manual", call })).toEqual({
      key: "manual",
      values: { name: "Laura" },
    });
  });
  it("todas las claves existen en los tres idiomas", async () => {
    const catalogs = await Promise.all([
      import("../../../messages/es.json"),
      import("../../../messages/en.json"),
      import("../../../messages/pt.json"),
    ]);
    const call = { name: "Laura", named: true };
    const places: Parameters<typeof orderPlaceLabel>[0][] = [
      { kind: "table", number: 7 },
      { kind: "pickup", call },
      { kind: "counter", call },
      { kind: "manual", call },
    ];
    for (const c of catalogs) {
      const ns = (c.default as unknown as Record<string, Record<string, string>>).orderPlace;
      expect(typeof ns.tableWithLabel).toBe("string");
      for (const place of places) {
        expect(typeof ns[orderPlaceLabel(place).key]).toBe("string");
      }
    }
  });
});

describe("orderCallName — `pickupName` se muestra TAL CUAL (paridad)", () => {
  it("los espacios repetidos de una recogida no se tocan", () => {
    // Hoy las pantallas pintan `order.pickupName` crudo. Normalizarlo
    // cambiaría el texto visible de cuentas que ya existen.
    expect(orderCallName({ ...base, pickupName: "María  José" }).name).toBe("María  José");
    expect(orderCallName({ ...base, pickupName: " Ana " }).name).toBe(" Ana ");
  });
  it("tampoco se le aplica el tope: es una columna vieja, no la de la caja", () => {
    const largo = "z".repeat(80);
    expect(orderCallName({ ...base, pickupName: largo }).name).toBe(largo);
  });
  it("en blanco sí cuenta como sin nombre: nunca un titular vacío", () => {
    for (const blank of ["", "   ", "\n"]) {
      expect(orderCallName({ ...base, pickupName: blank })).toEqual({
        name: "002A77",
        named: false,
      });
    }
  });
  it("el nombre de la caja sigue mandando sobre el de recogida", () => {
    expect(orderCallName({ ...base, customerName: "Laura", pickupName: "Ana" }).name).toBe("Laura");
  });
});
