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
  it.each(["mesapay.co", "www.mesapay.co", "mesapay.co:443", "www.mesapay.co:8443"])(
    "conserva las rutas de %s", (host) => {
      for (const https of [true, false]) {
        expect(route(host, "/menu", https).headers.get("x-middleware-next")).toBe("1");
      }
    },
  );

  it.each([true, false])("conserva origen exacto, puerto y query (HTTPS: %s)", (https) => {
    const origin = `${https ? "https" : "http"}://127.0.0.1:3599`;
    for (const [host, path, dest] of [
      ["admin.mesapay.co:443", "/restaurants", "/admin/restaurants"],
      ["tienda.mesapay.co:8443", "/menu", "/t/tienda/menu"],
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
