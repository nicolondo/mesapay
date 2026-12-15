import type Anthropic from "@anthropic-ai/sdk";
import { beforeEach, expect, it, vi } from "vitest";
import { usages } from "./catalog";
import { withModel } from "./retry";

const resolve = vi.hoisted(() => vi.fn());
vi.mock("./store", () => ({ resolveModel: resolve }));
const client = {} as Anthropic;
const retired = { status: 404, error: { error: { type: "not_found_error", message: "model: old was not found" } } };
beforeEach(() => {
  resolve.mockReset().mockResolvedValueOnce({ id: "old" }).mockResolvedValue({ id: "new" });
});

it.each(usages)("reintenta %s sólo una vez incluso ante otro modelo retirado", async usage => {
  const send = vi.fn().mockRejectedValue(retired);
  await expect(withModel(client, usage, send)).rejects.toBe(retired);
  expect(send.mock.calls.map(([m]) => m.id)).toEqual(["old", "new"]);
  expect(resolve).toHaveBeenNthCalledWith(2, client, usage, ["old"]);
  expect(resolve).toHaveBeenNthCalledWith(3, client, usage, ["old", "new"]);
});
it.each([400, 401, 429, 529, 404])("no reintenta %i de otro recurso", async status => {
  const err = { status, error: { type: "not_found_error", message: status === 404 ? "file missing" : "model: old" } };
  const send = vi.fn().mockRejectedValue(err);
  await expect(withModel(client, "menu", send)).rejects.toBe(err);
  expect(send).toHaveBeenCalledOnce();
  expect(resolve).toHaveBeenCalledOnce();
});

it("R6 conserva el error 404 original si falla la consulta del reemplazo", async () => {
  resolve.mockRejectedValueOnce(new Error("unavailable"));
  const send = vi.fn().mockRejectedValueOnce(retired);
  await expect(withModel(client, "insights", send)).rejects.toBe(retired);
  expect(send).toHaveBeenCalledOnce();
});
