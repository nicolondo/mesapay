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

it.each([["es", "24 horas"], ["en", "24 hours"], ["pt", "há pelo menos 24 horas"]])("aviso de catálogo en %s", async (locale, text) => {
  const message = await alertMessage({ usage: "catalog", preferred: "", effective: null }, locale);
  expect(message.text).toContain(text);
  expect(message.html).toContain(text);
});
