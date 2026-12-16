import { describe, expect, it } from "vitest";
import { keyLikeStrings, strictT } from "./strictIntl";

describe("strictT", () => {
  it("traduce del catálogo real, interpola y falla ante una clave inexistente", () => {
    const t = strictT("accountingExport");
    expect(t("export")).toBe("Exportar");
    expect(t("cutoffAt", { date: "30/11/2026" })).toBe("Corte al 30/11/2026");
    expect(t.has("export")).toBe(true);
    expect(() => strictT("opErp")("csvAccountName")).toThrow(/csvAccountName/);
    expect(() => strictT("noExiste")).toThrow(/namespace/);
  });

  it("detecta texto con pinta de clave", () => {
    expect(keyLikeStrings("Cuenta opErp.csvAccountName y accountingExport.total")).toEqual(["opErp.csvAccountName", "accountingExport.total"]);
    expect(keyLikeStrings("Lácteos del Valle S.A.S. · 900.123.456")).toEqual([]);
  });
});
