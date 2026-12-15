import { describe, expect, it } from "vitest";
import { dataSources, leadOrigin, leadOrigins, originFilter, parseLeadOrigin } from "./leadOrigin";

describe("lead origin", () => {
  for (const createdVia of ["manual", "import", "mcp", "whatsapp"] as const) {
    it.each(dataSources)(createdVia + " / %s", dataSource => {
      const origin = leadOrigin({ createdVia, dataSource });
      if (createdVia === "import" || createdVia === "whatsapp") expect(origin).toBe(createdVia);
      else if (dataSource === "apollo") expect(origin).toBe("apollo");
      else expect(origin).toBe(createdVia === "manual" ? "manual" : "ai_web");
      expect(parseLeadOrigin(origin)).toBe(origin);
    });
  }
  it("keeps WhatsApp out of the Apollo filter even with enriched data", () => {
    expect(originFilter("whatsapp")).toEqual({ createdVia: "whatsapp" });
    expect(originFilter("apollo").createdVia).toEqual({ in: ["manual", "mcp"] });
  });
  it("accepts only the list filters", () => {
    expect(leadOrigins.map(parseLeadOrigin)).toEqual(leadOrigins);
    expect(parseLeadOrigin("mcp")).toBeUndefined();
    expect(originFilter()).toEqual({});
  });
});
