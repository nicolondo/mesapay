import type Anthropic from "@anthropic-ai/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usages } from "./catalog";
import { incompatibleChecks, withModel } from "./retry";

const resolve = vi.hoisted(() => vi.fn());
const record = vi.hoisted(() => vi.fn());
vi.mock("./store", () => ({ resolveModel: resolve }));
vi.mock("./incompatible", () => ({ recordIncompatible: record }));
const client = {} as Anthropic;
const retired = { status: 404, error: { error: { type: "not_found_error", message: "model: old was not found" } } };
beforeEach(() => {
  record.mockReset().mockResolvedValue(false);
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

describe("400 tras un reemplazo", () => {
  const invalid = { status: 400, error: { type: "error", error: { type: "invalid_request_error", message: "tool_choice: type \"tool\" is not supported for this model." } } };

  it("propaga el 400 sin reintentar y lo comprueba con el modelo que lo recibió", async () => {
    const send = vi.fn().mockRejectedValue(invalid);
    await expect(withModel(client, "chart", send)).rejects.toBe(invalid);
    expect(send).toHaveBeenCalledOnce();
    await Promise.all(incompatibleChecks);
    expect(record).toHaveBeenCalledWith(client, "chart", "old", invalid);
  });

  it("tras un 404, un 400 del reemplazo se comprueba con el reemplazo", async () => {
    const send = vi.fn().mockRejectedValueOnce(retired).mockRejectedValueOnce(invalid);
    await expect(withModel(client, "judge", send)).rejects.toBe(invalid);
    await Promise.all(incompatibleChecks);
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(client, "judge", "new", invalid);
  });

  it.each([401, 429, 500, 529])("un %i no se comprueba", async status => {
    const err = { status, error: { error: { type: "invalid_request_error", message: "x" } } };
    await expect(withModel(client, "chart", vi.fn().mockRejectedValue(err))).rejects.toBe(err);
    await Promise.all(incompatibleChecks);
    expect(record).not.toHaveBeenCalled();
  });

  it("si el registro falla, el error original llega intacto", async () => {
    record.mockRejectedValueOnce(new Error("db down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(withModel(client, "chart", vi.fn().mockRejectedValue(invalid))).rejects.toBe(invalid);
    await Promise.all(incompatibleChecks);
    expect(warn).toHaveBeenCalledWith("ai_model_incompatible_unrecorded");
    warn.mockRestore();
  });
});
