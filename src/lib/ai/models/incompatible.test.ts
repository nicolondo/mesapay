import { expect, it } from "vitest";
import { isInvalidRequest, providerDetail } from "./incompatible";

const apiError = (body: unknown, message = "400 {\"type\":\"error\",\"error\":{...},\"request\":\"texto del comensal\"}") =>
  Object.assign(new Error(message), { status: 400, error: body });

it("guarda sólo el tipo y el mensaje estructurado del proveedor, recortados", () => {
  expect(providerDetail(apiError({ type: "error", error: { type: "invalid_request_error", message: "tool_choice: not\n  supported" } })))
    .toBe("invalid_request_error: tool_choice: not supported");
  const long = providerDetail(apiError({ type: "error", error: { type: "invalid_request_error", message: "x".repeat(1000) } }));
  expect(long).toHaveLength("invalid_request_error: ".length + 240);
  expect(providerDetail(apiError({ type: "error", error: { type: "invalid_request_error" } }))).toBe("invalid_request_error");
});

it("nunca recurre al message crudo del SDK ni al cuerpo sin estructura", () => {
  expect(providerDetail(apiError(undefined))).toBeNull();
  expect(providerDetail(apiError({ message: "cuerpo plano con datos de la petición" }))).toBeNull();
  expect(providerDetail(new Error("400 texto crudo"))).toBeNull();
  expect(providerDetail(null)).toBeNull();
});

it("sólo un 400 invalid_request_error cuenta como petición inválida", () => {
  expect(isInvalidRequest(apiError({ type: "error", error: { type: "invalid_request_error" } }))).toBe(true);
  expect(isInvalidRequest({ status: 400, error: { type: "error", error: { type: "authentication_error" } } })).toBe(false);
  expect(isInvalidRequest({ status: 404, error: { type: "error", error: { type: "invalid_request_error" } } })).toBe(false);
});
