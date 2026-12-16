// I1 e I3 en el cliente de «Sugerir con IA»: tope de tiempo, cancelación y
// descarte de una respuesta que llega cuando el formulario ya cambió.
import { describe, expect, it, vi } from "vitest";
import {
  expenseAccountAiErrorKey,
  requestExpenseAccountSuggestion,
  suggestionStillApplies,
  type ExpenseAccountSuggestionInputs,
} from "./expenseAccountAi";

const body = { description: "Luz", category: null, supplierId: null, documentType: "none", locale: "es" };
const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
/** fetch que nunca contesta, salvo que lo cancelen (como uno colgado). */
const hangingFetch = ((_url: string, init?: RequestInit) =>
  new Promise((_ok, fail) => {
    init?.signal?.addEventListener("abort", () => fail(new DOMException("aborted", "AbortError")));
  })) as unknown as typeof fetch;

describe("requestExpenseAccountSuggestion", () => {
  it("devuelve la cuenta elegida", async () => {
    const fetchImpl = vi.fn(async () => json(200, { choice: { code: "513505", reason: "Luz." } }));
    const r = await requestExpenseAccountSuggestion(body, { signal: new AbortController().signal, fetchImpl });
    expect(r).toEqual({ kind: "choice", code: "513505", reason: "Luz." });
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("I1: un servidor colgado se corta al cumplir el plazo → ai_unavailable", async () => {
    const started = Date.now();
    const r = await requestExpenseAccountSuggestion(body, {
      signal: new AbortController().signal,
      timeoutMs: 30,
      fetchImpl: hangingFetch,
    });
    expect(r).toEqual({ kind: "error", error: "ai_unavailable" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("I3: cancelarla (cerrar, guardar, elegir a mano) la marca cancelada, sin error", async () => {
    const ctrl = new AbortController();
    const pending = requestExpenseAccountSuggestion(body, { signal: ctrl.signal, timeoutMs: 5_000, fetchImpl: hangingFetch });
    ctrl.abort();
    await expect(pending).resolves.toEqual({ kind: "aborted" });
  });

  it("I2: el 429 llega como rate_limited y tiene su texto", async () => {
    const fetchImpl = vi.fn(async () => json(429, { error: "rate_limited" }));
    const r = await requestExpenseAccountSuggestion(body, { signal: new AbortController().signal, fetchImpl });
    expect(r).toEqual({ kind: "error", error: "rate_limited" });
    expect(expenseAccountAiErrorKey("rate_limited")).toBe("expenseAccountAiRateLimited");
  });

  it("sin red o con respuesta ilegible → ai_unavailable", async () => {
    const down = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await requestExpenseAccountSuggestion(body, { signal: new AbortController().signal, fetchImpl: down })).toEqual({
      kind: "error",
      error: "ai_unavailable",
    });
    const html = vi.fn(async () => new Response("<html>502</html>", { status: 502 }));
    expect(await requestExpenseAccountSuggestion(body, { signal: new AbortController().signal, fetchImpl: html })).toEqual({
      kind: "error",
      error: "ai_unavailable",
    });
  });
});

describe("suggestionStillApplies (I3)", () => {
  const asked: ExpenseAccountSuggestionInputs = {
    accountCode: "",
    description: "Recibo de luz",
    category: "Servicios",
    supplierId: "s1",
    documentType: "e_invoice",
  };
  it("igual que cuando se pidió (salvo espacios) → se aplica", () => {
    expect(suggestionStillApplies(asked, { ...asked, description: " Recibo de luz " })).toBe(true);
  });
  it("si eligió otra cuenta a mano o cambió algún dato → no se aplica", () => {
    expect(suggestionStillApplies(asked, { ...asked, accountCode: "519595" })).toBe(false);
    expect(suggestionStillApplies(asked, { ...asked, description: "Recibo de agua" })).toBe(false);
    expect(suggestionStillApplies(asked, { ...asked, category: "Arriendo" })).toBe(false);
    expect(suggestionStillApplies(asked, { ...asked, supplierId: "" })).toBe(false);
    expect(suggestionStillApplies(asked, { ...asked, documentType: "none" })).toBe(false);
  });
});
