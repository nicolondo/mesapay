import { describe, expect, it } from "vitest";
import { fromSalesSections } from "./fromSections";

describe("fromSalesSections", () => {
  const section = {
    key: "docs",
    title: "Documentos",
    headers: ["Fecha", "Documento", "Base"],
    rows: [
      [{ kind: "text" as const, value: "2026-11-03" }, { kind: "text" as const, value: "FV-880" }, { kind: "money" as const, cents: 125_000_000 }],
      [{ kind: "text" as const, value: null }, { kind: "text" as const, value: "2026-11-07" }, { kind: "money" as const, cents: null }],
    ],
  };

  it("una columna de días ISO pasa a fechas; una mixta sigue siendo texto", () => {
    const [out] = fromSalesSections([section]);
    expect(out!.columns.map((c) => c.kind)).toEqual(["date", "text", "money"]);
    expect(out!.rows[0]!.cells[0]).toEqual({ k: "date", iso: "2026-11-03" });
    expect(out!.rows[1]!.cells[0]).toEqual({ k: "date", iso: null });
    expect(out!.rows[1]!.cells[1]).toEqual({ k: "text", v: "2026-11-07" });
  });
});
