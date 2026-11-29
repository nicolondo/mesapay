import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import config from "../next.config";
import { middleware } from "./middleware";

afterEach(() => vi.unstubAllEnvs());

function route(host: string, path: string, https = true) {
  // NextRequest uses this build flag to expose the original listener URL.
  vi.stubEnv("__NEXT_NO_MIDDLEWARE_URL_NORMALIZE", config.skipProxyUrlNormalize ? "1" : "");
  const headers = new Headers({ host });
  if (https) headers.set("x-forwarded-proto", "https");
  return middleware(new NextRequest(`${https ? "https" : "http"}://127.0.0.1:3599${path}`, { headers }));
}

describe("enrutado detrás del proxy TLS", () => {
  it.each(["mesapay.co", "www.mesapay.co", "mesapay.co:443", "www.mesapay.co:8443", "otro.example", "127.0.0.1:3599", ""])(
    "conserva las rutas de %s", (host) => {
      for (const https of [true, false]) {
        expect(route(host, "/menu", https).headers.get("x-middleware-next")).toBe("1");
      }
    },
  );

  it.each([true, false])("conserva origen exacto, puerto y query (HTTPS: %s)", (https) => {
    const origin = `${https ? "https" : "http"}://127.0.0.1:3599`;
    for (const [host, path, dest] of [
      ["admin.mesapay.co:443", "/", "/admin"],
      ["tienda.mesapay.co:443", "/menu", "/t/tienda/menu"],
      ["tienda.mesapay.co", "/", "/t/tienda"],
      ["tienda.mesapay.co", "/order/123", "/t/tienda/order/123"],
      ["tienda.mesapay.co", "/pay/123", "/t/tienda/pay/123"],
    ]) {
      const query = "?q=a%2Fb&q=2";
      expect(route(host, path + query, https).headers.get("x-middleware-rewrite")).toBe(origin + dest + query);
    }
  });

  it.each([
    ["admin", "/signin"], ["admin", "/admin/restaurants"], ["admin", "/api/admin/groups"],
    ["admin", "/api/crm/leads"], ["admin", "/api/manifest/app"], ["admin", "/sw.js"],
    ["tienda", "/t/tienda/menu"], ["tienda", "/api/tenant/tienda/guest"], ["tienda", "/privacidad"],
  ])("conserva %s %s", (sub, path) => {
    expect(route(sub + ".mesapay.co", path).headers.get("x-middleware-next")).toBe("1");
  });

  it.each(["admin", "tienda"])("conserva las raíces de la aplicación y los recursos en %s", (sub) => {
    for (const path of ["/operator", "/group", "/comercial", "/comercial/crm", "/api/version",
      "/api/operator/x", "/api/tenant/x", "/uploads", "/fonts", "/icons",
      "/icon.png", "/apple-icon.png", "/terminos", "/.well-known/apple-developer-merchantid-domain-association"]) {
      expect(route(sub + ".mesapay.co", path).headers.get("x-middleware-next"), path).toBe("1");
    }
  });

  it.each(["/cuenta", "/cuenta/entrar"])("reserva la cuenta de plataforma %s para los hosts de plataforma", (path) => {
    expect(route("tienda.mesapay.co", path).status).toBe(404);
    expect(route("tienda.mesapay.co", "/t/tienda" + path).headers.get("x-middleware-next")).toBe("1");
    for (const host of ["mesapay.co", "www.mesapay.co", "admin.mesapay.co"]) {
      expect(route(host, path).headers.get("x-middleware-next")).toBe("1");
    }
  });

  it("solo enruta un comercio por el puerto del origen configurado", () => {
    const host = "tienda.mesapay.co:8443";
    vi.stubEnv("APP_PUBLIC_BASE_URL", "https://mesapay.co");
    expect(route(host, "/menu").status).toBe(404);
    vi.stubEnv("APP_PUBLIC_BASE_URL", "https://mesapay.co:8443");
    expect(route(host, "/menu").headers.get("x-middleware-rewrite")).toContain("/t/tienda/menu");
    expect(route("tienda.mesapay.co", "/menu").status).toBe(404);
  });

  it.each(["/icon.png", "/fonts/font.woff", "/uploads/photo"])("omite la cabecera de comercio en el recurso %s", (path) => {
    for (const host of ["mesapay.co", "tienda.mesapay.co"]) {
      expect(route(host, path + "?tenant=tienda").headers.has("x-tenant-slug")).toBe(false);
    }
  });

  it.each(["tienda_mala.mesapay.co", "a.b.mesapay.co", ".mesapay.co"])("rechaza el slug inválido de %s", (host) => {
    expect(route(host, "/").status).toBe(404);
    expect(route(host, "/api/version").status).toBe(404);
  });

  it.each(["/../../admin", "/menu/%2e%2e/admin"])("respeta la ruta normalizada de %s", (path) => {
    expect(route("tienda.mesapay.co", path).headers.get("x-middleware-next")).toBe("1");
  });

  it("conserva el selector por query en el ápice", () => {
    const result = route("mesapay.co", "/?tenant=tienda");
    expect(result.headers.get("x-middleware-next")).toBe("1");
    expect(result.headers.get("x-tenant-slug")).toBe("tienda");
  });

  it.each(["/api/mcp-crm/mcp", "/crm-connector/authorize", "/api/crm-oauth/token",
    "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/api/mcp-crm/mcp"])(
    "solo sirve %s en el ápice", (path) => {
      vi.stubEnv("APP_PUBLIC_BASE_URL", "https://mesapay.co");
      expect(route("mesapay.co", path).headers.get("x-middleware-next")).toBe("1");
      for (const sub of ["admin", "tienda", "www"]) {
        expect(route(sub + ".mesapay.co", path + "?tenant=tienda").status).toBe(404);
      }
    },
  );
});
