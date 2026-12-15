import { describe, expect, it } from "vitest";
import type { ThreadMessage } from "@/lib/whatsapp/panel/thread";
import { Bubble, sameMessage } from "./ChatThread";

// Regresión: Bubble estaba declarado DENTRO de ChatThread. Cada sondeo (5 s)
// y cada tecla del compositor creaban un componente nuevo, React desmontaba
// todas las burbujas y el audio volvía a 0:00 y las imágenes se volvían a
// pedir. La prueba de navegador (e2e/whatsapp-media-thread.spec.ts) lo
// comprueba de punta a punta; aquí, que la identidad y el memo se sostienen.
const message = (over: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id: "m1", author: "contact", kind: "audio", text: null, sentAt: "2026-12-15T12:00:00.000Z",
  source: "live", status: "sent", revoked: false,
  media: { state: "ready", mime: "audio/ogg", ptt: true, durationSeconds: 20 }, ...over,
});

describe("burbuja del hilo de WhatsApp", () => {
  it("es un componente de módulo memorizado: no se recrea con el hilo", async () => {
    const again = (await import("./ChatThread")).Bubble;
    expect(again).toBe(Bubble);
    expect((Bubble as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
  });

  it("un sondeo sin cambios (objetos nuevos, mismo contenido) no vuelve a pintarla", () => {
    const compare = (Bubble as unknown as { compare: (a: object, b: object) => boolean }).compare;
    const callback = () => {};
    const before = { chatId: "c1", message: message(), onMediaChanged: callback };
    expect(compare(before, { chatId: "c1", message: message(), onMediaChanged: callback })).toBe(true);
    // Cambios reales sí: descarga terminada, eliminación, otro chat.
    expect(compare(before, { ...before, message: message({ media: { state: "pending" } }) })).toBe(false);
    expect(compare(before, { ...before, message: message({ revoked: true }) })).toBe(false);
    expect(compare(before, { ...before, chatId: "c2" })).toBe(false);
    expect(sameMessage(message(), message())).toBe(true);
    expect(sameMessage(message(), message({ text: "x" }))).toBe(false);
  });
});
