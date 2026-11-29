import { describe, expect, it } from "vitest";
import { ticketDestinationOf } from "./ticketDestination";

const base = {
  shortCode: "A4F2-77C496-58E6EF-6C25C8",
  orderType: "dineIn",
  tableNumber: 7,
  tableKind: "standard",
};

describe("ticketDestinationOf", () => {
  it("una mesa del salón sigue imprimiendo su número (sin cambios)", () => {
    expect(ticketDestinationOf(base)).toEqual({ kind: "table", number: 7 });
  });

  it("el mostrador de un comercio counter es la mesa 0", () => {
    expect(ticketDestinationOf({ ...base, tableNumber: 0 })).toEqual({
      kind: "table",
      number: 0,
    });
  });

  it("recogida: el nombre de quien recoge (sin cambios)", () => {
    expect(
      ticketDestinationOf({
        ...base,
        orderType: "pickup",
        tableNumber: -1,
        tableKind: "pickup",
        pickupName: "Ana",
      }),
    ).toEqual({ kind: "pickup", name: "Ana" });
  });

  it("venta del POS: el nombre del cliente en la línea gigante", () => {
    expect(
      ticketDestinationOf({
        ...base,
        tableNumber: -1000,
        tableKind: "pos",
        customerName: "Laura",
      }),
    ).toEqual({ kind: "counter", name: "Laura" });
  });

  it("venta del POS sin nombre: el código corto, nunca «Mesa -1000»", () => {
    expect(
      ticketDestinationOf({ ...base, tableNumber: -1000, tableKind: "pos" }),
    ).toEqual({ kind: "counter", name: "A4F2" });
  });

  it("el nombre de la caja gana sobre el de recogida si ambos están", () => {
    expect(
      ticketDestinationOf({
        ...base,
        tableNumber: -1000,
        tableKind: "pos",
        customerName: "Laura",
        pickupName: "Ana",
      }),
    ).toEqual({ kind: "counter", name: "Laura" });
  });
});
