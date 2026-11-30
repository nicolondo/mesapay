import { describe, expect, it } from "vitest";
import { CUSTOMER_NAME_MAX_LENGTH, limitCustomerNameInput, normalizeCustomerName } from "./customerName";

describe("normalizeCustomerName", () => {
  it("deja en paz un nombre normal", () => {
    expect(normalizeCustomerName("Laura")).toBe("Laura");
    expect(normalizeCustomerName("María Fernanda")).toBe("María Fernanda");
  });

  it("recorta los extremos", () => {
    expect(normalizeCustomerName("  Laura  ")).toBe("Laura");
  });

  it("colapsa saltos de línea y tabulaciones: una comanda es de una línea", () => {
    expect(normalizeCustomerName("Laura\nGómez")).toBe("Laura Gómez");
    expect(normalizeCustomerName("Laura\r\n\tGómez")).toBe("Laura Gómez");
    expect(normalizeCustomerName("Laura    Gómez")).toBe("Laura Gómez");
    expect(normalizeCustomerName("\n\nLaura\n\n")).toBe("Laura");
  });

  it.each([null, undefined, "", "   ", "\n", "\t\r\n "])(
    "sin nada útil (%j) devuelve null, nunca cadena vacía",
    (raw) => {
      expect(normalizeCustomerName(raw)).toBeNull();
    },
  );

  it("corta en el tope para que no empuje el precio fuera del papel", () => {
    const largo = "a".repeat(200);
    expect(normalizeCustomerName(largo)).toHaveLength(CUSTOMER_NAME_MAX_LENGTH);
  });

  it("el tope se mide DESPUÉS de colapsar los espacios", () => {
    // 40 letras separadas por espacios dobles: colapsa a 79 y corta en 40.
    const raw = Array.from({ length: 40 }, (_, i) => String(i % 10)).join("  ");
    expect(normalizeCustomerName(raw)).toHaveLength(CUSTOMER_NAME_MAX_LENGTH);
  });

  it("un nombre que cabe justo no se toca", () => {
    const justo = "b".repeat(CUSTOMER_NAME_MAX_LENGTH);
    expect(normalizeCustomerName(justo)).toBe(justo);
  });

  it("no es string ⇒ null (datos viejos o un cuerpo manipulado)", () => {
    expect(normalizeCustomerName(42 as unknown as string)).toBeNull();
  });
});

describe("normalizeCustomerName — los dos casos que rompían el guardado", () => {
  it("39 letras + un emoji no deja medio par sustituto", () => {
    // `slice(0, 40)` por unidades UTF-16 cortaba el emoji por la mitad y
    // Prisma no puede persistir esa cadena.
    const raw = "a".repeat(39) + "🙂";
    const out = normalizeCustomerName(raw)!;
    expect(Array.from(out)).toHaveLength(CUSTOMER_NAME_MAX_LENGTH);
    // Sin sustitutos SUELTOS (un emoji son dos, emparejados): la cadena
    // es UTF-16 bien formada y la ida y vuelta por UTF-8 no la cambia.
    expect(out.isWellFormed()).toBe(true);
    expect(Buffer.from(out, "utf8").toString("utf8")).toBe(out);
    expect(out.endsWith("🙂")).toBe(true);
  });


  it("el corte por unidades UTF-16 sí dejaba medio carácter (lo que se arregló)", () => {
    const roto = ("a".repeat(39) + "🙂").slice(0, CUSTOMER_NAME_MAX_LENGTH);
    expect(roto.isWellFormed()).toBe(false);
  });

  it("un NUL interior se va: PostgreSQL lo rechaza con 22021", () => {
    expect(normalizeCustomerName("Lau\u0000ra")).toBe("Laura");
    expect(normalizeCustomerName("\u0000")).toBeNull();
    expect(normalizeCustomerName("Laura\u0000")).toBe("Laura");
  });

  it("el resto de controles invisibles tampoco llega a la comanda", () => {
    expect(normalizeCustomerName("La\u0007u\u001Bra\u007F")).toBe("Laura");
    expect(normalizeCustomerName("Lau\u009Bra")).toBe("Laura");
  });

  it("un emoji entero cabe y cuenta como un carácter", () => {
    expect(normalizeCustomerName("🙂")).toBe("🙂");
    const cuarenta = "🙂".repeat(40);
    expect(Array.from(normalizeCustomerName(cuarenta)!)).toHaveLength(40);
    expect(Array.from(normalizeCustomerName("🙂".repeat(50))!)).toHaveLength(40);
  });

  it("acentos y eñes cuentan como un carácter cada uno", () => {
    expect(normalizeCustomerName("ñ".repeat(40))).toHaveLength(40);
    expect(normalizeCustomerName("María José Muñoz")).toBe("María José Muñoz");
  });
});

describe("normalizeCustomerName — los separadores no pegan palabras", () => {
  it.each([
    ["TAB", "\u0009"],
    ["LF", "\u000A"],
    ["VT", "\u000B"],
    ["FF", "\u000C"],
    ["CR", "\u000D"],
  ])("%s se vuelve UN espacio, no desaparece", (_name, ch) => {
    expect(normalizeCustomerName(`Laura${ch}Gómez`)).toBe("Laura Gómez");
  });

  it("una mezcla de separadores sigue dando un solo espacio", () => {
    expect(normalizeCustomerName("Laura\u000B\u000C\t\nGómez")).toBe("Laura Gómez");
  });

  it("los controles invisibles sí desaparecen, sin dejar espacio", () => {
    expect(normalizeCustomerName("Laura\u0000Gómez")).toBe("LauraGómez");
    expect(normalizeCustomerName("Laura\u0007Gómez")).toBe("LauraGómez");
  });
});

describe("el tope MIENTRAS SE ESCRIBE", () => {
  it("cuenta puntos de código, no unidades UTF-16", () => {
    // 39 letras + un emoji = 40 puntos de código, 41 unidades UTF-16.
    const name = "a".repeat(39) + "😀";
    expect([...name]).toHaveLength(CUSTOMER_NAME_MAX_LENGTH);
    expect(limitCustomerNameInput(name)).toBe(name);
    // `maxLength=40` del input lo cortaba acá y dejaba medio par sustituto.
    expect(name.length).toBe(CUSTOMER_NAME_MAX_LENGTH + 1);
  });

  it("de ahí en adelante sí recorta, y por puntos de código", () => {
    const largo = "a".repeat(39) + "😀" + "b";
    expect([...limitCustomerNameInput(largo)]).toHaveLength(CUSTOMER_NAME_MAX_LENGTH);
    expect(limitCustomerNameInput(largo).endsWith("😀")).toBe(true);
  });

  it("no normaliza: el espacio entre dos palabras sigue ahí al teclear", () => {
    expect(limitCustomerNameInput("Laura ")).toBe("Laura ");
  });
});
