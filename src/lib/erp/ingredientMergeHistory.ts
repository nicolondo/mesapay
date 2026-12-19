// Snapshots, not FKs. Keep the whole chain on the live ingredient so a
// second merge also preserves old links, invoice names and ledger events.
import { z } from "zod";

const event = z.object({
  sourceId: z.string(), sourceName: z.string(),
  targetId: z.string(), targetName: z.string(),
  // Ids only for rows originally recorded on this source. Events before
  // per-row attribution still provide their former names and merge notice.
  movementIds: z.array(z.string()).optional(),
  at: z.string().datetime(), actor: z.string(), token: z.string(),
});
export type MergeEvent = z.infer<typeof event>;

export function mergeEvents(value: unknown): MergeEvent[] {
  return value == null ? [] : z.array(event).parse(value);
}

export function withFormerNames<T extends { mergeHistory?: unknown }>(row: T) {
  const { mergeHistory, ...item } = row;
  const formerNames = mergeEvents(mergeHistory).map((e) => e.sourceName);
  return formerNames.length ? { ...item, formerNames } : item;
}
