import { describe, expect, it } from "vitest";
import {
  dinerAuthDestination,
  dinerAuthHref,
  dinerAuthReturnQuery,
  dinerLoginReturn,
  dinerMenuReturn,
  dinerPostAuthReturn,
} from "./dinerMenuReturn";

describe("volver a la carta", () => {
  it.each([null, "", "//evil.com", "https://evil.com", "javascript:alert(1)",
    "/t/otro/menu", "/t/casa2/menu", "/t/casa/../otro/menu", "/t/casa/%2e%2e/otro",
    "/t/casa/menu\\..\\otro", "/t/casa/cuenta/entrar"])("descarta %s", (from) => {
    expect(dinerMenuReturn("casa", from)).toBe("/t/casa");
  });

  it("respeta los retornos internos del login sin permitir que salgan del comercio", () => {
    const order = "/t/casa/order/123?tab=1";
    expect(dinerLoginReturn("casa", order)).toBe(order);
    for (const target of [null, "//evil.com", "https://evil.com", "javascript:alert(1)",
      "/t/otra/menu", "/t/casa/../otra", "/t/casa/%2e%2e/otra", "/t/casa/..\\otra"]) {
      expect(dinerLoginReturn("casa", target)).toBe("/t/casa/cuenta");
    }
  });

  it("post-auth cae en la carta ante destinos maliciosos o Mi cuenta", () => {
    expect(dinerPostAuthReturn("casa", "//evil.com")).toBe("/t/casa/menu");
    expect(dinerPostAuthReturn("casa", "/t/otro/menu")).toBe("/t/casa/menu");
    expect(dinerPostAuthReturn("casa", "/t/casa/cuenta")).toBe("/t/casa/menu");
    expect(dinerPostAuthReturn("casa", null)).toBe("/t/casa/menu");
    const order = "/t/casa/order/abc?x=1";
    expect(dinerPostAuthReturn("casa", order)).toBe(order);
  });

  it("mantiene el QR, la cuenta, el modo y el idioma al pasar por el registro", () => {
    const menu = "/t/casa/menu?table=A%2BB&order=123&browse=1&lang=pt";
    for (const page of ["entrar", "registro"] as const) {
      const href = dinerAuthHref("casa", page, menu);
      const from = new URL(href, "https://example.test").searchParams.get("from");
      expect(dinerMenuReturn("casa", from)).toBe(menu);
    }
  });

  // Destinos que nunca deben salir del comercio ni llevar a la API.
  const EVIL = [
    "//evil.com", "\\\\evil.com", "/\\evil.com", "https://evil.com/t/casa/menu",
    "javascript:alert(1)", "data:text/html,x", "/t/casa/../../admin", "/t/casa/%2e%2e/otra",
    "/t/casa.evil.com/menu", "/t/otra/menu", "/t/casa2/cuenta", "/api/tenant/casa/diner/logout",
    "/t/casa/menu\r\nSet-Cookie: a=b", " //evil.com",
  ];

  it.each(EVIL)("from malicioso %j: la carta propia", (from) => {
    expect(dinerAuthDestination("casa", { from })).toBe("/t/casa/menu");
    expect(dinerAuthDestination("casa", { from, callbackUrl: "/t/casa/cuenta" })).toBe("/t/casa/menu");
    expect(dinerAuthReturnQuery("casa", { from })).toBe("");
  });

  it.each(EVIL)("callbackUrl malicioso %j: «Mi cuenta» del comercio", (callbackUrl) => {
    expect(dinerAuthDestination("casa", { callbackUrl })).toBe("/t/casa/cuenta");
    expect(dinerAuthReturnQuery("casa", { callbackUrl })).toBe("callbackUrl=%2Ft%2Fcasa%2Fcuenta");
  });

  it("desde «Mi cuenta» (sin `from`) vuelve a «Mi cuenta»", () => {
    expect(dinerAuthDestination("casa", { callbackUrl: "/t/casa/cuenta" })).toBe("/t/casa/cuenta");
    const q = dinerAuthReturnQuery("casa", { callbackUrl: "/t/casa/cuenta" });
    const back = new URLSearchParams(q);
    expect(dinerAuthDestination("casa", { from: back.get("from"), callbackUrl: back.get("callbackUrl") }))
      .toBe("/t/casa/cuenta");
  });

  it("desde la carta, `from` manda sobre `callbackUrl` y conserva la mesa", () => {
    const menu = "/t/casa/menu?table=A%2BB";
    expect(dinerAuthDestination("casa", { from: menu, callbackUrl: "/t/casa/cuenta" })).toBe(menu);
    const back = new URLSearchParams(dinerAuthReturnQuery("casa", { from: menu }));
    expect(dinerAuthDestination("casa", { from: back.get("from") })).toBe(menu);
  });

  it("sin parámetros, la carta", () => {
    expect(dinerAuthDestination("casa", {})).toBe("/t/casa/menu");
    expect(dinerAuthReturnQuery("casa", {})).toBe("");
  });
});
