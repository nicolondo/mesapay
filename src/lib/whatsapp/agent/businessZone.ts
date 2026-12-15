import type { Prisma } from "@prisma/client";

const zone = "America/Bogota";
export function businessZone(hours: Prisma.JsonValue) {
  const value = hours && typeof hours === "object" && !Array.isArray(hours) ? hours.timeZone : null;
  if (typeof value !== "string" || value === zone) return zone;
  try { return new Intl.DateTimeFormat("es-CO", { timeZone: value }).resolvedOptions().timeZone; }
  catch { return zone; }
}
