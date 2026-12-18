import { describe, expect, it } from "vitest";
import { parseSalesFilters, SALES_ANALYSIS_PATH } from "./filters";
import { restoredPeriodHref, serializePeriod } from "./periodMemory";

const now = Date.UTC(2026, 10, 15);
const save = (query: string) => serializePeriod(parseSalesFilters(new URLSearchParams(query)), now);
const day = 86_400_000;

describe("sales period memory", () => {
  it("restores the time axis without restoring the period", () => {
    const saved = save("periodo=semana&tiempo=pago&mesero=abc&comparar=no");
    expect(restoredPeriodHref("", saved, now + 30 * day)).toBe(`${SALES_ANALYSIS_PATH}?tiempo=pago`);
  });

  it("ignores a legacy stored period and keeps the default month", () => {
    const legacy = JSON.stringify({
      period: "ayer",
      axis: "pedido",
      categories: [],
      savedAt: now,
    });
    expect(restoredPeriodHref("", legacy, now)).toBeNull();
    const legacyAxis = JSON.stringify({
      period: "ayer",
      axis: "pago",
      categories: [],
      savedAt: now,
    });
    expect(restoredPeriodHref("", legacyAxis, now)).toBe(`${SALES_ANALYSIS_PATH}?tiempo=pago`);
  });

  it("restores remaining categories with the default period and respects expiration", () => {
    const saved = save("categoria=old&categoria=wines&categoria=food");
    expect(restoredPeriodHref("", saved, now, ["food", "wines"])).toBe(
      SALES_ANALYSIS_PATH + "?categoria=wines&categoria=food",
    );
    expect(restoredPeriodHref("", saved, now, [])).toBeNull();
    expect(restoredPeriodHref("", saved, now + 31 * day, ["food"])).toBeNull();
  });

  it("does not restore custom date ranges from storage", () => {
    const query = "periodo=rango&desde=2026-10-01&hasta=2026-10-31";
    expect(restoredPeriodHref("", save(query), now)).toBeNull();
    const withAxis = save(query + "&tiempo=pago");
    expect(restoredPeriodHref("", withAxis, now)).toBe(`${SALES_ANALYSIS_PATH}?tiempo=pago`);
  });

  it("leaves any explicit URL and the default selection alone", () => {
    expect(restoredPeriodHref("comparar=no", save("periodo=mes"), now)).toBeNull();
    expect(restoredPeriodHref("periodo=mes", save("tiempo=pago"), now)).toBeNull();
    expect(restoredPeriodHref("", save("periodo=30d"), now)).toBeNull();
    expect(restoredPeriodHref("", save(""), now)).toBeNull();
  });

  it("ignores expired, future and malformed records", () => {
    expect(restoredPeriodHref("", save("periodo=mes&tiempo=pago"), now + 30 * day + 1)).toBeNull();
    expect(restoredPeriodHref("", save("periodo=mes"), now - 1)).toBeNull();
    for (const saved of [null, "{", "null", "{}", save("tiempo=pago").replace("pago", "invalid")]) {
      expect(restoredPeriodHref("", saved, now)).toBeNull();
    }
  });
});
