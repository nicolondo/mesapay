import { expect, it, vi } from "vitest";
import { alertMessage, deliverAlerts } from "./notify";

const m = vi.hoisted(() => ({ send: vi.fn(), claim: vi.fn(), sent: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {
  aiModelEvent: {
    findMany: async () => [{ id: "event", usage: "insights", preferred: "retired", effective: null }],
    updateMany: m.claim, update: m.sent,
  },
  user: { findFirst: async () => ({ email: "admin@example.invalid", emailLocale: "en" }) },
} }));
vi.mock("@/lib/mailer", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/mailer")>(), sendEmail: m.send,
}));

it("sólo el proceso que reclama el evento envía el aviso", async () => {
  m.claim.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
  m.send.mockResolvedValue(true);
  await Promise.all([deliverAlerts(), deliverAlerts()]);
  expect(m.send).toHaveBeenCalledOnce();
  expect(m.sent).toHaveBeenCalledOnce();
  expect(m.send).toHaveBeenCalledWith(expect.objectContaining({ subject: "MESAPAY · Review the model for Pulso" }));
});

it.each(["es", "en", "pt"])("incluye la reevaluación de WhatsApp en %s", async locale => {
  const message = await alertMessage({ usage: "whatsapp", preferred: "a", effective: "<new>" }, locale);
  expect(message.text).toMatch(/evaluación|evaluation|avaliação/);
  expect(message.html).not.toContain("<new>");
});

it.each([["es", "alrededor de un día"], ["en", "about a day"], ["pt", "há cerca de um dia"]])("aviso de catálogo en %s", async (locale, text) => {
  const message = await alertMessage({ usage: "catalog", preferred: "", effective: null }, locale);
  expect(message.text).toContain(text);
  expect(message.html).toContain(text);
});

it.each([["es", "rechazó una petición"], ["en", "rejected a request"], ["pt", "rejeitou uma solicitação"]])(
  "aviso de reemplazo incompatible en %s, con la respuesta del proveedor escapada", async (locale, text) => {
    const message = await alertMessage({
      usage: "whatsapp", preferred: "claude-opus-5-5", effective: "claude-opus-6",
      kind: "incompatible", detail: "fallbacks: <not supported>",
    }, locale);
    expect(message.text).toContain(text);
    expect(message.text).toContain("claude-opus-6");
    expect(message.text).toContain("fallbacks: <not supported>");
    expect(message.html).not.toContain("<not supported>");
    expect(message.text).toMatch(/evaluación|evaluation|avaliação/);
    // Un 400 no demuestra que la función esté rota: no lo afirma y explica que el aviso se retira solo.
    expect(message.text).not.toMatch(/la función falla|the feature fails|a função falha/);
    expect(message.text).toMatch(/se retira solo|clears on its own|some sozinho/);
  });
