import type { CrmLeadChannel, CrmLeadDataSource, Prisma } from "@prisma/client";

export const dataSources = ["apollo", "web_research", "directory", "referral", "other"] as const;
export const leadOrigins = ["apollo", "ai_web", "manual", "import"] as const;
export type LeadOrigin = (typeof leadOrigins)[number];
export type LeadProvenance = { createdVia: CrmLeadChannel; dataSource: CrmLeadDataSource };

export function leadOrigin({ createdVia, dataSource }: LeadProvenance): LeadOrigin {
  if (createdVia === "import") return "import";
  if (dataSource === "apollo") return "apollo";
  return createdVia === "mcp" ? "ai_web" : "manual";
}

export function parseLeadOrigin(value: unknown): LeadOrigin | undefined {
  return leadOrigins.find(origin => origin === value);
}

export function originFilter(origin?: LeadOrigin): Prisma.CrmLeadWhereInput {
  switch (origin) {
    case "apollo": return { createdVia: { not: "import" }, dataSource: "apollo" };
    case "ai_web": return { createdVia: "mcp", dataSource: { not: "apollo" } };
    case "manual": return { createdVia: "manual", dataSource: { not: "apollo" } };
    case "import": return { createdVia: "import" };
    default: return {};
  }
}
