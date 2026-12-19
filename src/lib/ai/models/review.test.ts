import { usages } from "./catalog";
import { expect, it, vi } from "vitest";
import { reviewModels } from "./review";
const m = vi.hoisted(() => ({ menu: vi.fn(), resolve: vi.fn() }));
vi.mock("./store", () => ({ resolveUses: m.resolve, scopeFor: (client: { id: string }) => client.id }));
vi.mock("./notify", () => ({ deliverAlerts: async () => {} }));
vi.mock("./client", () => ({ optionalClient: () => ({ id: "a" }) }));
vi.mock("@/lib/menuAiConfig", () => ({ getMenuAiClient: m.menu }));

it("agrupa sólo las credenciales coincidentes y revisa todos los usos", async () => {
  m.menu.mockResolvedValueOnce({ id: "a" }).mockResolvedValueOnce({ id: "b" });
  expect(await reviewModels()).toEqual({ checked: 1, failed: 0 });
  expect([...m.resolve.mock.calls[0][1]].sort()).toEqual([...usages].sort());
  expect(m.resolve.mock.calls[0][1]).toContain("whatsappSummary");
  expect(await reviewModels(true)).toEqual({ checked: 2, failed: 0 });
  expect(m.resolve.mock.calls[1][1]).not.toContain("menu");
  expect(m.resolve.mock.calls[2][1]).toEqual(["menu"]);
});

it("informa del fallo con un código fijo sin publicar datos del proveedor", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    m.menu.mockResolvedValueOnce({ id: "a" });
    m.resolve.mockRejectedValueOnce(new Error("private"));
    expect(await reviewModels()).toEqual({ checked: 0, failed: 1 });
    expect(log.mock.calls).toEqual([["ai_model_review_failed"]]);
  } finally {
    log.mockRestore();
  }
});
