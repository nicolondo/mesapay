import { describe, expect, it } from "vitest";
import { createListRequests, sameListFilters, type ListFilters } from "./pipelineRequests";

const filters = (patch: Partial<ListFilters> = {}): ListFilters =>
  ({ stage: "all", q: "", assignedTo: "", ...patch });

describe("sameListFilters", () => {
  it("compara la tupla entera", () => {
    expect(sameListFilters(filters(), filters())).toBe(true);
    expect(sameListFilters(filters(), filters({ origin: "manual" }))).toBe(false);
    expect(sameListFilters(filters({ q: "ana" }), filters())).toBe(false);
    expect(sameListFilters(filters({ stage: "nuevo" }), filters())).toBe(false);
    expect(sameListFilters(filters({ assignedTo: "u1" }), filters())).toBe(false);
  });

  it("no distingue «sin origen» de undefined", () => {
    expect(sameListFilters(filters({ origin: undefined }), filters())).toBe(true);
  });
});

describe("createListRequests", () => {
  it("sólo la última lanzada sigue vigente", () => {
    const requests = createListRequests();
    const primera = requests.start(filters({ origin: "manual" }));
    expect(primera.isCurrent()).toBe(true);
    const segunda = requests.start(filters({ origin: "import" }));
    expect(primera.isCurrent()).toBe(false);
    expect(segunda.isCurrent()).toBe(true);
  });

  it("aborta la anterior al lanzar otra", () => {
    const requests = createListRequests();
    const primera = requests.start(filters());
    expect(primera.signal.aborted).toBe(false);
    const segunda = requests.start(filters({ q: "ana" }));
    expect(primera.signal.aborted).toBe(true);
    expect(segunda.signal.aborted).toBe(false);
  });

  it("cada lectura conserva la tupla con la que salió", () => {
    const requests = createListRequests();
    const manual = requests.start(filters({ origin: "manual" }));
    requests.start(filters({ origin: "manual", q: "pizza" }));
    // La primera sigue describiendo lo suyo aunque ya no esté vigente.
    expect(manual.filters).toEqual(filters({ origin: "manual" }));
    expect(requests.pending()).toEqual(filters({ origin: "manual", q: "pizza" }));
  });

  it("A → B → A: la respuesta de la primera A no puede aplicarse", () => {
    const requests = createListRequests();
    const primeraA = requests.start(filters({ origin: "manual" }));
    const b = requests.start(filters({ origin: "import" }));
    const segundaA = requests.start(filters({ origin: "manual" }));
    expect(primeraA.isCurrent()).toBe(false);
    expect(b.isCurrent()).toBe(false);
    expect(segundaA.isCurrent()).toBe(true);
  });

  it("al abortar todo, nada de lo que vuele puede aplicarse", () => {
    const requests = createListRequests();
    const enVuelo = requests.start(filters({ origin: "manual" }));
    requests.abort();
    expect(enVuelo.signal.aborted).toBe(true);
    expect(enVuelo.isCurrent()).toBe(false);
    expect(requests.pending()).toBeNull();
  });
});
