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

describe("ticketDestinationOf — un nombre que la térmica pueda imprimir", () => {
  const pos = { ...base, tableNumber: -1000, tableKind: "pos" };

  it("un nombre de solo emoji no deja la línea gigante en blanco", () => {
    // CP850 descarta los emoji: sin respaldo, el cocinero vería una
    // comanda sin destinatario.
    const dest = ticketDestinationOf({ ...pos, customerName: "🙂🎉" });
    expect(dest).toEqual({ kind: "counter", name: "A4F2" });
  });

  it("un nombre con emoji Y letras conserva las letras", () => {
    expect(ticketDestinationOf({ ...pos, customerName: "Laura 🙂" })).toEqual({
      kind: "counter",
      name: "Laura 🙂",
    });
  });

  it("acentos y eñes sobreviven: son el caso normal", () => {
    expect(ticketDestinationOf({ ...pos, customerName: "Muñoz" })).toEqual({
      kind: "counter",
      name: "Muñoz",
    });
    expect(ticketDestinationOf({ ...pos, customerName: "João" })).toEqual({
      kind: "counter",
      name: "João",
    });
  });

  it("saltos de línea colapsados y nombre largo cortado", () => {
    expect(ticketDestinationOf({ ...pos, customerName: "Laura\nGómez" })).toEqual({
      kind: "counter",
      name: "Laura Gómez",
    });
    expect(
      (ticketDestinationOf({ ...pos, customerName: "z".repeat(200) }) as { name: string }).name,
    ).toHaveLength(40);
  });

  it("emoji y además un código vacío: nunca una línea gigante en blanco", () => {
    const dest = ticketDestinationOf({ ...pos, shortCode: "", customerName: "🙂" });
    expect((dest as { name: string }).name.length).toBeGreaterThan(0);
  });
});
