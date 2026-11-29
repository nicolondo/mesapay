import { describe, expect, it } from "vitest";
import { dataSources, leadOrigin, leadOrigins, originFilter, parseLeadOrigin } from "./leadOrigin";

describe("lead origin", () => {
  for (const createdVia of ["manual", "import", "mcp"] as const) {
    it.each(dataSources)(createdVia + " / %s", dataSource => {
      const origin = leadOrigin({ createdVia, dataSource });
      if (createdVia === "import") expect(origin).toBe("import");
      else if (dataSource === "apollo") expect(origin).toBe("apollo");
      else expect(origin).toBe(createdVia === "manual" ? "manual" : "ai_web");
      expect(parseLeadOrigin(origin)).toBe(origin);
    });
  }
  it("accepts only the four list filters", () => {
    expect(leadOrigins.map(parseLeadOrigin)).toEqual(leadOrigins);
    expect(parseLeadOrigin("mcp")).toBeUndefined();
    expect(originFilter()).toEqual({});
  });
});
