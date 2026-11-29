import { z } from "zod";

export const unitNamesSchema = z
  .array(z.string().trim().min(1).max(80))
  .max(100)
  .optional()
  .transform((arr) => {
    if (!arr) return arr;
    // dedupe case-insensitive while preserving original casing of first occurrence
    const seen = new Set<string>();
    return arr.filter((n) => {
      const key = n.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });
