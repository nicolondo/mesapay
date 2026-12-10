import { describe, expect, it } from "vitest";
import { BULK_MAX_IDS, splitBulkIds } from "./bulkBatches";

describe("splitBulkIds — H12: el cliente parte la selección en lotes", () => {
  it("una selección pequeña va en un solo lote", () => {
    expect(splitBulkIds(["a", "b", "c"])).toEqual([["a", "b", "c"]]);
  });

  it("más del tope se parte en lotes del tamaño máximo", () => {
    const ids = Array.from({ length: BULK_MAX_IDS * 2 + 7 }, (_, n) => `id-${n}`);
    const batches = splitBulkIds(ids);
    expect(batches).toHaveLength(3);
    expect(batches[0]).toHaveLength(BULK_MAX_IDS);
    expect(batches[1]).toHaveLength(BULK_MAX_IDS);
    expect(batches[2]).toHaveLength(7);
    expect(batches.flat()).toEqual(ids);
  });

  it("quita repetidos antes de partir: el recuento es de ids únicos", () => {
    expect(splitBulkIds(["a", "a", "b"])).toEqual([["a", "b"]]);
  });

  it("una selección vacía no produce lotes", () => {
    expect(splitBulkIds([])).toEqual([]);
  });

  it("ningún lote supera lo que acepta la API", () => {
    const ids = Array.from({ length: 5_000 }, (_, n) => `id-${n}`);
    for (const batch of splitBulkIds(ids)) expect(batch.length).toBeLessThanOrEqual(BULK_MAX_IDS);
  });
});
