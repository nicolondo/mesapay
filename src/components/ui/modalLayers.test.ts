import { describe, expect, it } from "vitest";
import { MODAL_LEVEL, registerModalLayer, subscribeModalLayers, topModalLayer } from "./modalLayers";

const el = (name: string) => ({ name }) as unknown as HTMLElement;

describe("capas modales: solo la de más arriba recibe teclado y foco", () => {
  it("manda el nivel; a igual nivel, la más reciente; al cerrarse, vuelve la de abajo", () => {
    const review = el("revisión");
    const alert = el("aviso");
    const changes: string[] = [];
    const stop = subscribeModalLayers(() => changes.push(String((topModalLayer() as unknown as { name: string } | null)?.name)));
    // El aviso llega ANTES de abrir la revisión: sigue arriba (más nivel).
    const closeAlert = registerModalLayer(alert, MODAL_LEVEL.priority);
    const closeReview = registerModalLayer(review, MODAL_LEVEL.page);
    expect(topModalLayer()).toBe(alert);
    closeAlert();
    expect(topModalLayer()).toBe(review);
    // Llega DESPUÉS: también arriba.
    const closeAgain = registerModalLayer(alert, MODAL_LEVEL.priority);
    expect(topModalLayer()).toBe(alert);
    closeAgain();
    const other = el("otra revisión");
    const closeOther = registerModalLayer(other, MODAL_LEVEL.page);
    expect(topModalLayer()).toBe(other);
    closeOther();
    closeReview();
    expect(topModalLayer()).toBeNull();
    expect(changes).toEqual(["aviso", "aviso", "revisión", "aviso", "revisión", "otra revisión", "revisión", "undefined"]);
    stop();
  });
});
